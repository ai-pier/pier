import { collaborationPrompt } from './prompts.ts';
import { Grouping } from './grouping.ts';
import { roleVersion } from './coordinator.ts';
import { formatIntakePrompt } from './intake.ts';
import { registerGroupingRoutes } from './routes/grouping.ts';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { registerCli } from './cli.ts';
import { matterTools } from './tools.ts';
import type { FastifyInstance } from 'fastify';
import { isReadOnlyPermissionMode, PierError } from '@ai-pier/core';
import { readMatterContext, matterLimits, defaultMatterContextMode } from './model.ts';
import { normalizeDoneWhenInput } from './done-when.ts';
import { pluginProtocolVersion, type PierPlugin } from '@ai-pier/core/runtime';
import type { PierPluginSkillBundle } from '@ai-pier/core/plugin';
import { RecursiveDelegationEngine } from './engine.ts';
import { inheritSessionLineage } from './lineage.ts';
import { emitDispatched, emitMemoryInjected, memoryPointers, type MemoryCounts } from './events.ts';
import { MattersStore, type MatterMemoryStore } from './store.ts';
import { PostgresMattersStore } from './store-postgres.ts';
import type { MattersStoreLike } from './store-types.ts';
import { createMatterRouteContext } from './routes/context.ts';
import { registerMatterRoutes } from './routes/matters.ts';
import { registerBootstrapRoute } from './routes/bootstrap.ts';
import { registerRoutingEvidenceRoute } from './routes/routing-evidence.ts';
import { isSessionGroupProtected } from './session-protection.ts';
import { registerSettingsRoutes } from './routes/settings.ts';
import { registerSessionRoutes } from './routes/sessions.ts';
import { registerDelegationRoutes } from './routes/delegations.ts';
import { registerDispatchRoute } from './routes/dispatch.ts';
import { registerHandoverRoute } from './routes/handover.ts';
import { registerResolveRoute } from './routes/resolve.ts';
import { registerNativeGroupsRoutes } from './routes/native-groups.ts';
import { registerDirectoryRoutes } from './routes/directory.ts';
import { registerGlobalMemoryRoutes } from './routes/global-memory.ts';
import { matchesGlobalMemoryAudience } from './global-memory-model.ts';
import { contributeGlobalMemoryDelta } from './global-memory-contributor.ts';
import { composeDeliveredHooks, prepareDelegationAutoRearm } from './delegation-rearm.ts';
import { reconcileHabitLearningOnEvent } from './habit-learning.ts';
import {
  resolveStarterTemplates,
  resolveStarterTemplatesFaultIsolated,
  type MatterStarterTemplateOverlay,
} from './starter-templates.ts';
import { BUILTIN_STARTER_TEMPLATES } from './starter-templates-data.ts';
import {
  createMatterAttentionFilter,
  createMatterAttentionProvider,
} from './attention-provider.ts';
import { createMatterTopologyProvider } from './topology-provider.ts';
import { registerMatterSuccessionHooks } from './succession-adapter.ts';

export * from './intake.ts';
export { DEFAULT_ROLE_PROMPTS } from './prompts.ts';
export type { WorktreeInfo } from './worktree.ts';
export { Grouping } from './grouping.ts';
export { dispatchTarget } from './routes/dispatch.ts';
export { MattersStore, SqliteMatterMemoryStore, type MatterMemoryStore } from './store.ts';
export { PostgresMatterMemoryStore, PostgresMattersStore } from './store-postgres.ts';
export type { MatterMemoryStoreLike, MattersStoreLike } from './store-types.ts';
export { RecursiveDelegationEngine } from './engine.ts';

export interface MattersPluginOptions {
  memoryStore?: MatterMemoryStore;
  coalesceMs?: number;
  worktreeBase?: string;
  starterTemplates?: readonly MatterStarterTemplateOverlay[];
}

function automatic(pluginData?: Record<string, unknown>) {
  const selection = pluginData?.matters;
  return (
    !!selection && typeof selection === 'object' && 'mode' in selection && selection.mode === 'auto'
  );
}

export function createMattersPlugin(options: MattersPluginOptions = {}): PierPlugin {
  const programmaticStarterTemplates =
    options.starterTemplates !== undefined
      ? resolveStarterTemplates(BUILTIN_STARTER_TEMPLATES, options.starterTemplates)
      : undefined;
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'matters',
    exclusiveCapabilities: ['session-grouping'],
    name: 'Recursive Matters, Memory & Delegation',
    description: 'Group sessions, share inherited memory and coordinate delegated work.',
    version: manifest.version,
    cli: registerCli,
    skill: readStandaloneSkillBody,
    skillSummary: mattersSkillSummary,
    skills: mattersSkillBundles,
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    async server(host) {
      if (typeof host.readOperation !== 'function')
        throw new Error('Matters requires host.readOperation');
      const unsubscribes: Array<() => void> = [];
      for (const tool of matterTools) host.registerAgentTool(tool);
      const coalesceMs = options.coalesceMs ?? host.options?.coalesceMs;
      if (
        coalesceMs !== undefined &&
        (typeof coalesceMs !== 'number' || !Number.isFinite(coalesceMs) || coalesceMs < 0)
      )
        throw new Error('Invalid coalesceMs');
      const starterTemplates =
        programmaticStarterTemplates ??
        resolveStarterTemplatesFaultIsolated(
          BUILTIN_STARTER_TEMPLATES,
          host.options?.starterTemplates,
          ({ index, id, reason }) => {
            host.log('error', 'matters.starter_template_overlay_invalid', {
              index,
              ...(id !== undefined && { id }),
              reason,
            });
          },
        );
      let store: MattersStoreLike;
      if (host.database) {
        const pgStore = new PostgresMattersStore(host.database, options.memoryStore);
        await pgStore.init();
        store = pgStore;
      } else {
        store = new MattersStore(host.stateDir, options.memoryStore);
      }
      const engine = new RecursiveDelegationEngine(store, host, { coalesceMs });

      const grouping = new Grouping(store, host);
      host.registerSessionCreationHook?.(
        async ({ text, requestId, cwd, pluginData, settings, supportsPierMcp, pierMcp }) => {
          if (
            (pluginData?.matters && !automatic(pluginData)) ||
            isReadOnlyPermissionMode(settings?.permissionMode) ||
            pierMcp === 'read'
          )
            return;
          const exp = await store.getExperimentalSettings();
          if (!exp.enabled || !exp.autoGroupEnabled) return;
          await store.startIntake(requestId, cwd, roleVersion(exp));
          return {
            text: formatIntakePrompt(text, requestId, {
              behavior: exp.rolePrompts.coordinator,
              hasMcp: supportsPierMcp && (!!pierMcp || automatic(pluginData)),
            }),
            ...(automatic(pluginData) && supportsPierMcp && { pierMcp: pierMcp ?? 'read-write' }),
          };
        },
      );
      unsubscribes.push(
        host.onEvent((event) => {
          void grouping
            .handleEvent(event)
            .catch(() =>
              host.log('warn', 'Matter observation failed', { sessionId: event.sessionId }),
            );
        }),
      );
      unsubscribes.push(
        host.onHumanSendLifecycle((event) => {
          void grouping.handleHumanSend(event);
        }),
      );
      const context = createMatterRouteContext(host, store, engine, starterTemplates);
      const { matterGrants, assertMatterAccess, canAccessMatter, pendingClaimSeqBeforeSend } =
        context;

      // Generic, read-only routing scope authorizer: validates caller access to
      // shared matter-scoped routing preferences and projects nearest-first ancestors.
      host.registerRoutingScopeAuthorizer?.(async (req, scope, scopeId, action) => {
        if (scope !== 'matter') return undefined;
        const matter = await store.getMatter(scopeId);
        if (!matter) return { allowed: false };
        const allowed = await canAccessMatter(req, action, matter);
        if (!allowed) return { allowed: false };
        const ancestors = await store.ancestorChain(matter.id);
        const visibleAncestors: string[] = [];
        for (const ancestor of [...ancestors].reverse()) {
          if (await canAccessMatter(req, 'read', ancestor)) {
            visibleAncestors.push(ancestor.id);
          }
        }
        return { allowed: true, ancestorScopeIds: visibleAncestors };
      });

      // Generic, read-only permission contribution: the target matter's own
      // policy wins, then the nearest ancestor up to the root. The daemon maps
      // the returned tier onto the target runtime catalog without escalation.
      host.registerDefaultPermissionModeResolver?.(async (ctx) => {
        const matterContext = readMatterContext(ctx.pluginData);
        if (!matterContext) return undefined;
        const matter = await store.getMatter(matterContext.matterId);
        if (!matter) return undefined;
        return context.matterPermissionMode(matter);
      });
      // Register read-only session topology contributor so generic consumers can
      // group sessions and skip managed child sessions without coupling to Matters.
      host.registerSessionTopologyProvider?.(createMatterTopologyProvider(host, store));
      const progressReviews = registerMatterSuccessionHooks(
        host,
        store,
        engine,
        context.dispatchPrompts,
      );
      // Register plugin attention provider & filter: surface needs-human delegations into
      // GET /api/attention and suppress historical failure remnants on settled member sessions
      // while strictly respecting multi-tenant resource isolation.
      host.registerAttentionProvider(createMatterAttentionProvider(host, store));
      host.registerAttentionFilter?.(createMatterAttentionFilter(host, store));

      // 1. Subscribe cleanly to Pier's native event stream & human sends.
      unsubscribes.push(
        host.onEvent((event) => {
          void reconcileHabitLearningOnEvent(store, event).catch((error) => {
            host.log('warn', 'matters.habit_learning.reconcile_failed', {
              sessionId: event.sessionId,
              eventType: event.type,
              error: error instanceof Error ? error.message : String(error),
            });
          });
          return engine.handleEvent(event);
        }),
      );
      unsubscribes.push(host.onHumanSendLifecycle((ev) => engine.handleHumanSendLifecycle(ev)));
      if (typeof host.watchEvents === 'function') {
        const persistedCursor = await store.getEventCursor?.();
        try {
          unsubscribes.push(
            host.watchEvents(
              {
                types: ['turn.completed', 'turn.failed', 'turn.interrupted'],
                ...(persistedCursor && { after: persistedCursor }),
              },
              async (batch) => {
                // Process every event before committing the durable cursor; any error
                // must reject without advancing `event_cursor` so failed terminal events replay.
                for (const event of batch.events) {
                  await engine.handleTerminalReplayEvent(event);
                }
                await store.saveEventCursor?.({ epoch: batch.epoch, cursor: batch.cursor });
              },
            ),
          );
        } catch (error) {
          host.log('warn', 'pier.matters.watch_events_unavailable', {
            code: error instanceof PierError ? error.code : 'watch_events_failed',
          });
        }
      }

      // A request can rebuild its envelope. Keep only its final counts until creation succeeds.
      const creationMemory = new WeakMap<object, MemoryCounts>();
      // Validate before native creation. Only collaborating sessions receive a role pointer.
      host.registerCreatePromptContributor(async ({ text, pierMcp, pluginData, request }) => {
        const matterContext = readMatterContext(pluginData);
        if (!matterContext) return text;
        const prompt = pluginData && context.dispatchPrompts.get(pluginData);
        if (matterContext.dispatch && !prompt)
          throw new PierError('invalid_request', '派发信息仅由事项派发接口生成。', 400);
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
        const effMem = await store.effectiveMemory(matter.id);
        const { memoryKeys, counts } = memoryPointers(effMem);
        const targetRole = matterContext.role ?? 'member';
        const globalMemoryKeys = (effMem.global ?? [])
          .filter((entry) =>
            matchesGlobalMemoryAudience(entry.audience, {
              role: targetRole,
              contextMode: 'collaborate',
            }),
          )
          .map((entry) => entry.key);
        if (pluginData) creationMemory.set(pluginData, counts);
        return collaborationPrompt(
          text,
          {
            matterId: matter.id,
            matterTitle: matter.title,
            ancestorTitles: ancestors.map((a) => a.title),
            role: targetRole,
            supervisorSessionId: matterContext.supervisorSessionId,
            goal: matterContext.goal,
            acceptanceCriteria: matterContext.acceptanceCriteria,
            doneWhen: normalizeDoneWhenInput(matterContext.doneWhen),
            memoryKeys,
            ...(globalMemoryKeys.length ? { globalMemoryKeys } : {}),
            coordinatorHintAddon:
              targetRole === 'coordinator' ? matterContext.coordinatorHintAddon : undefined,
            hasMcp: !!pierMcp,
          },
          prompt ?? { experimental: await store.getExperimentalSettings() },
          pierMcp === 'read',
        );
      });

      // 2b. One-time lazy introduction for existing sessions explicitly switched to collaborate mode,
      //     plus passive watermark-gated next-turn delta hints for workspace global shared memory.
      //     Only enrolled Pilot sessions can receive an unbound coordinator prompt.
      host.registerSendPromptContributor(async (input) => {
        const { sessionId, requestId, pierMcp, isHumanSend } = input;
        const binding = await store.getBinding(sessionId);
        const auto = await grouping.prepare(input, binding);
        const text = auto?.text ?? input.text;
        const matter = binding && (await store.getMatter(binding.matterId));
        if (!binding || !matter || matter.status !== 'active') return auto ?? { text };
        const onRearmDelivered = await prepareDelegationAutoRearm({
          sessionId,
          matterId: matter.id,
          text: input.text,
          requestId,
          isHumanSend,
          store,
          engine,
        });
        if (binding.contextMode !== 'collaborate')
          return onRearmDelivered ? { text, onDelivered: onRearmDelivered } : { text };
        const targetSig = `${binding.matterId}:${binding.role}`;
        const intro = await store.getIntroductionState(sessionId);
        const needsIntro = !(intro.signature === targetSig && intro.requestId !== requestId);
        if (needsIntro) {
          const ancestors = await store.ancestorChain(matter.id);
          const effMem = await store.effectiveMemory(matter.id);
          const { memoryKeys, counts } = memoryPointers(effMem);
          const globalMemoryKeys = (effMem.global ?? [])
            .filter((entry) => matchesGlobalMemoryAudience(entry.audience, binding))
            .map((entry) => entry.key);
          const latestGlobalRev = await store.getGlobalMemoryRevision();
          const openSupervised = (
            await store.listDelegations({
              childSessionId: sessionId,
              onlyOpen: true,
            })
          )[0];
          const enriched = collaborationPrompt(
            text,
            {
              matterId: matter.id,
              matterTitle: matter.title,
              ancestorTitles: ancestors.map((a) => a.title),
              role: binding.role,
              supervisorSessionId: openSupervised?.supervisorSessionId,
              goal: openSupervised?.goal,
              acceptanceCriteria: openSupervised?.acceptanceCriteria,
              doneWhen: openSupervised?.doneWhen,
              memoryKeys,
              ...(globalMemoryKeys.length ? { globalMemoryKeys } : {}),
              coordinatorHintAddon:
                binding.role === 'coordinator' ? intro.pendingHintAddon : undefined,
              hasMcp: !!pierMcp,
            },
            {
              experimental: await store.getExperimentalSettings(),
              mode: openSupervised?.dispatchMode,
              briefCoordinator: !!auto,
            },
            pierMcp === 'read',
          );
          return {
            text: enriched,
            onDelivered: composeDeliveredHooks(
              async () => {
                await store.markSessionIntroduced(sessionId, targetSig, requestId);
                if (latestGlobalRev > 0) {
                  await store.markSessionGlobalMemorySeen(
                    sessionId,
                    latestGlobalRev,
                    requestId,
                    latestGlobalRev,
                  );
                }
                if (intro.signature !== targetSig)
                  emitMemoryInjected(host, sessionId, matter.id, binding.role, counts);
                host.notifyWorkspaceChange();
              },
              auto?.onDelivered,
              onRearmDelivered,
            ),
          };
        }

        const delta = await contributeGlobalMemoryDelta({
          store,
          host,
          binding,
          matter,
          sessionId,
          text,
          requestId,
          pierMcp,
        });
        const onDelivered = composeDeliveredHooks(
          delta.onDelivered,
          auto?.onDelivered,
          onRearmDelivered,
        );
        return onDelivered ? { text: delta.text, onDelivered } : { text: delta.text };
      });

      // 3. After session creation, persist binding & optional delegation automatically.
      unsubscribes.push(
        host.onSessionCreated(async (info) => {
          const { sessionId, requestId, agent, pluginData, cwd, deviceId } = info;
          if (await isSessionGroupProtected(host, sessionId)) return;
          const matterContext = readMatterContext(pluginData);
          if (!matterContext) {
            if (
              !info.sourceSessionId &&
              !deviceId &&
              (!pluginData?.matters || automatic(pluginData)) &&
              (await grouping.enabled())
            )
              await grouping.created(requestId, sessionId, !!info.pierMcp);
            return;
          }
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
            const latestGlobalRev = await store.getGlobalMemoryRevision();
            if (latestGlobalRev > 0) {
              await store.markSessionGlobalMemorySeen(
                sessionId,
                latestGlobalRev,
                requestId,
                latestGlobalRev,
              );
            }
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
                doneWhen: matterContext.doneWhen,
                stallTimeoutMs: matterContext.stallTimeoutMs,
                maxAutoRounds: matterContext.maxAutoRounds,
                ...matterContext.dispatch,
                cwd,
                deviceId,
              });
              emitDispatched(host, delegation, agent, createdSession?.provider);
              await engine.markChildRunning(delegation.id, sessionId);
            }
          }
          host.notifyWorkspaceChange();
        }),
      );

      // 3b. Generic fork / runtime-switch lineage. Runs independently of
      // pluginData: a plain `pier fork` carries no matter context, but the
      // source session's binding still determines inheritance. Idempotent, so
      // the synchronous notification and durable journal replay both apply it.
      unsubscribes.push(
        host.onSessionCreated(async (info) => {
          await inheritSessionLineage({ store, host, wake: engine }, info);
        }),
      );

      // 4. Mount REST routes inside Pier's authenticated /api scope (multi-tenant & MatterGrant aware).
      host.registerRoutes(
        (rawApi) => {
          const api = rawApi as FastifyInstance;

          registerGroupingRoutes(api, context, grouping);
          registerSettingsRoutes(api, context);
          registerMatterRoutes(api, context);
          registerRoutingEvidenceRoute(api, context);
          registerBootstrapRoute(api, context, options.worktreeBase);
          registerSessionRoutes(api, context);
          registerDelegationRoutes(api, context);
          registerDispatchRoute(api, context, options.worktreeBase);
          registerHandoverRoute(api, context, progressReviews);
          registerResolveRoute(api, context);
          registerNativeGroupsRoutes(api, context);
          registerDirectoryRoutes(api, context);
          registerGlobalMemoryRoutes(api, context);
        },
        {
          allowUserPrincipals: true,
          allowRequestAs: [
            { method: 'POST', path: '/matters/dispatch-presets/preview' },
            { method: 'POST', path: '/matters/dispatch-presets/apply' },
            { method: 'GET', path: '/matters' },
            { method: 'GET', path: '/matters/routing-evidence' },
            { method: 'GET', path: '/matters/:matterId' },
            { method: 'GET', path: '/matters/sessions/:sessionId/role' },
            { method: 'GET', path: '/matters/sessions/:sessionId/context' },
            { method: 'POST', path: '/matters/bootstrap' },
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
      await engine.recoverCallbacks();
      await grouping.recover();
      return {
        async close() {
          pendingClaimSeqBeforeSend.clear();
          for (const stop of unsubscribes.splice(0)) stop();
          engine.close();
          await grouping.close();
          await store.close();
        },
      };
    },
  };
}
export * from './cold-start.ts';
export * from './starter-templates.ts';
export * from './starter-templates-data.ts';
export * from './model.ts';
export * from './done-when.ts';
export * from './stall-watchdog.ts';
export * from './delivery-receipt.ts';
export * from './context-pack.ts';
export * from './callback-batching.ts';
export * from './handover-types.ts';
export * from './native-groups.ts';
export * from './habit-learning.ts';
export { executeCoordinatorHandover, assertNotDemotedCoordinator } from './handover.ts';
export * from './client.ts';
export * from './directory-model.ts';
export * from './directory-client.ts';
export * from './global-memory-model.ts';
export * from './global-memory-client.ts';
export * from './memory-budget.ts';
export * from './tools.ts';
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const webRoot = new URL(manifest.pierWeb, import.meta.url);
const standaloneSkillPath = new URL('../skills/pier-matters/SKILL.md', import.meta.url);

function stripFrontmatter(markdown: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n*/.exec(markdown);
  return match ? markdown.slice(match[0].length) : markdown;
}

export function parseSkillFrontmatterDescription(markdown: string): string {
  const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1];
  const raw = header?.match(/^description:\s*(.+)$/m)?.[1]?.trim();
  if (!raw) {
    throw new Error('Missing frontmatter description in skills/pier-matters/SKILL.md');
  }
  if (raw.startsWith('"')) {
    const match = /^("(?:[^"\\]|\\.)*")(?:\s+#.*)?$/.exec(raw);
    if (!match) {
      throw new Error('Invalid double-quoted frontmatter description');
    }
    return JSON.parse(match[1]!) as string;
  }
  if (raw.startsWith("'")) {
    const match = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(raw);
    if (!match) {
      throw new Error('Invalid single-quoted frontmatter description');
    }
    return match[1]!.replace(/''/g, "'");
  }
  const unquoted = raw.replace(/\s+#.*$/, '').trim();
  if (!unquoted) {
    throw new Error('Missing frontmatter description in skills/pier-matters/SKILL.md');
  }
  return unquoted;
}

function readStandaloneSkillBody(): string {
  return stripFrontmatter(readFileSync(standaloneSkillPath, 'utf8')).trim();
}

export const mattersSkillDescription = parseSkillFrontmatterDescription(
  readFileSync(standaloneSkillPath, 'utf8'),
);

export const mattersSkillSummary = [
  '## Recursive Matters, Shared Memory & Multi-Coordinator Delegation (`@ai-pier/plugin-matters`)',
  '',
  'Group related sessions into nested Matters with inherited shared memory, coordinator roles, isolated worktree dispatches, structured receipts, and atomic handover (`pier matter start|list|show|create|assign|dispatch|note|memory|delegations|handover`, MCP tools `matters_list`/`matter_bootstrap`/`matter_context`/`matter_dispatch`/`matter_memory_upsert`/`matter_handover`).',
  'Read standalone skill `pier-matters` immediately whenever the user asks to start a matter, act as coordinator/lead, dispatch parallel child sessions, manage shared matter memory, or hand over a coordinator.',
].join('\n');

export const mattersSkillBundles: readonly PierPluginSkillBundle[] = [
  {
    name: 'pier-matters',
    description: mattersSkillDescription,
    body: readStandaloneSkillBody,
  },
];

export const mattersPlugin = createMattersPlugin();
export default mattersPlugin;
