import { homedir } from 'node:os';
import type { FastifyInstance } from 'fastify';
import { PierError, agentIdPattern, providerIdPattern } from '@ai-pier/core';
import { coldStartLocales } from '../cold-start.ts';
import { emitMemoryUpserted } from '../events.ts';
import {
  MAX_HABIT_HISTORY_SESSIONS,
  triggerMatterHabitLearning,
  type LearnMatterHabitsInput,
  type LearnMatterHabitsResult,
} from '../habit-learning.ts';
import {
  discoverNativeGroups,
  formatImportedGroupSourceMemory,
  nativeGroupLimits,
  toPublicNativeGroupCandidate,
  type ImportNativeGroupItemResult,
  type ImportNativeGroupsInput,
  type ImportNativeGroupsResult,
  type NativeGroupsListResponse,
} from '../native-groups.ts';
import type { Matter, MatterSessionBinding } from '../model.ts';
import { isSessionGroupProtected } from '../session-protection.ts';
import type { MatterRouteContext } from './context.ts';
import { matterIdParams } from './schemas.ts';

function parseBoolQuery(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

export function registerNativeGroupsRoutes(
  api: FastifyInstance,
  {
    host,
    store,
    canAccessMatter,
    assertMatterAccess,
    assertNoMatterGrant,
    resolveCreationOwner,
    resolvePierMcp,
  }: MatterRouteContext,
) {
  async function loadVisibleMatters(req: unknown): Promise<Matter[]> {
    const all = await store.listMatters({ includeArchived: true });
    const principal = host.getRequestPrincipal(req);
    if (!principal || principal.role === 'admin') return all;
    const visible: Matter[] = [];
    for (const matter of all) {
      if (await canAccessMatter(req, 'read', matter)) visible.push(matter);
    }
    return visible;
  }

  api.get<{ Querystring: { includeDirectories?: string; agent?: string; scopeKey?: string } }>(
    '/plugins/matters/native-groups',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            includeDirectories: { type: 'string', enum: ['0', '1', 'true', 'false'] },
            agent: { type: 'string', pattern: agentIdPattern.source },
            scopeKey: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (req): Promise<NativeGroupsListResponse> => {
      assertNoMatterGrant(req);
      const includeDirectories = parseBoolQuery(req.query.includeDirectories);
      const principal = host.getRequestPrincipal(req);
      const ownerId = principal?.role === 'user' ? principal.id : null;
      const scopeKey = req.query.scopeKey?.trim() || null;
      const [catalog, bindings, matters] = await Promise.all([
        host.listSessionsForRequest(req),
        store.listBindings(),
        loadVisibleMatters(req),
      ]);
      const discovered = discoverNativeGroups({
        sessions: catalog.sessions,
        bindings,
        matters,
        includeDirectories,
        ownerId,
        scopeKey,
        homeDir: homedir(),
        ...(req.query.agent && { agent: req.query.agent }),
      });
      return {
        groups: discovered.map(toPublicNativeGroupCandidate),
        totalSessions: catalog.sessions.length,
        includeDirectories,
      };
    },
  );

  api.post<{ Body: ImportNativeGroupsInput }>(
    '/plugins/matters/native-groups/import',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            groupKeys: {
              type: 'array',
              maxItems: nativeGroupLimits.maxImportGroupsPerRequest,
              items: {
                type: 'string',
                minLength: 1,
                maxLength: nativeGroupLimits.maxGroupKeyChars,
              },
            },
            allNative: { type: 'boolean' },
            includeDirectories: { type: 'boolean' },
            agent: { type: 'string', pattern: agentIdPattern.source },
            scopeKey: { type: 'string', minLength: 1, maxLength: 128 },
            reassign: { type: 'boolean' },
            dryRun: { type: 'boolean' },
            learnHabits: { type: 'boolean' },
            coordinatorAgent: { type: 'string', pattern: agentIdPattern.source },
            coordinatorModel: { type: 'string', minLength: 1, maxLength: 128 },
            coordinatorEffort: { type: 'string', minLength: 1, maxLength: 32 },
            coordinatorProvider: { type: 'string', pattern: providerIdPattern.source },
            maxHistorySessions: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_HABIT_HISTORY_SESSIONS,
            },
            locale: { type: 'string', enum: [...coldStartLocales] },
          },
        },
      },
    },
    async (req): Promise<ImportNativeGroupsResult> => {
      assertNoMatterGrant(req);
      const body = req.body ?? {};
      const requestedKeys = [
        ...new Set((body.groupKeys ?? []).map((k) => k.trim()).filter(Boolean)),
      ];
      const allNative = body.allNative === true;
      if (!allNative && requestedKeys.length === 0) {
        throw new PierError(
          'invalid_request',
          '请通过 groupKeys 指定要导入的分组，或传 allNative: true 导入全部原生分组。',
          400,
        );
      }

      const dryRun = body.dryRun === true;
      const reassign = body.reassign === true;
      const learnHabits = body.learnHabits === true;
      const includeDirectories =
        body.includeDirectories === true ||
        requestedKeys.some((key) => key.includes('|directory|'));
      const scopeKey = body.scopeKey?.trim() || undefined;

      const { ownerId, principal } = await resolveCreationOwner(req, {
        title: 'import',
        ...(scopeKey && { scopeKey }),
      });
      const [catalog, bindings, visibleMatters] = await Promise.all([
        host.listSessionsForRequest(req),
        store.listBindings(),
        loadVisibleMatters(req),
      ]);

      const discovered = discoverNativeGroups({
        sessions: catalog.sessions,
        bindings,
        matters: visibleMatters,
        includeDirectories,
        ownerId: ownerId ?? null,
        scopeKey: scopeKey ?? null,
        homeDir: homedir(),
        ...(body.agent && { agent: body.agent }),
      });
      const byKey = new Map(discovered.map((g) => [g.groupKey, g]));

      const selectedGroups = allNative
        ? [
            ...discovered.filter((g) => g.source === 'native'),
            ...requestedKeys
              .map((key) => byKey.get(key))
              .filter((g): g is NonNullable<typeof g> => g !== undefined && g.source !== 'native'),
          ]
        : requestedKeys
            .map((key) => byKey.get(key))
            .filter((g): g is NonNullable<typeof g> => g !== undefined);

      if (selectedGroups.length > nativeGroupLimits.maxImportGroupsPerRequest) {
        throw new PierError(
          'invalid_request',
          `单次最多导入 ${nativeGroupLimits.maxImportGroupsPerRequest} 个分组（当前匹配 ${selectedGroups.length} 个），请缩小筛选范围或分批指定 groupKeys。`,
          400,
        );
      }

      const bindingBySession = new Map<string, Pick<MatterSessionBinding, 'matterId'>>(
        bindings.map((b) => [b.sessionId, { matterId: b.matterId }]),
      );
      const simulatedAssignedThisBatch = new Set<string>();
      const items: ImportNativeGroupItemResult[] = [];
      let createdMatters = 0;
      let reusedMatters = 0;
      let assignedSessions = 0;
      let skippedSessions = 0;
      let startedHabitLearners = 0;
      let mutated = false;

      for (const group of selectedGroups) {
        const preExistingMatter = await store.findMatterBySourceGroupKey(group.groupKey, {
          ownerId: ownerId ?? null,
          scopeKey: scopeKey ?? null,
        });
        if (preExistingMatter) {
          await assertMatterAccess(req, 'write', preExistingMatter);
        }

        if (dryRun) {
          const simulatedMatterId = preExistingMatter?.id ?? `dryrun:${group.groupKey}`;
          const plannedSessionIds: string[] = [];
          let skipped = 0;
          for (const session of group.sessions) {
            if (simulatedAssignedThisBatch.has(session.id)) {
              skipped += 1;
              continue;
            }
            const currentBinding = bindingBySession.get(session.id);
            if (currentBinding) {
              if (currentBinding.matterId === simulatedMatterId) {
                skipped += 1;
                continue;
              }
              if (!reassign) {
                skipped += 1;
                continue;
              }
              if (!currentBinding.matterId.startsWith('dryrun:')) {
                const previousMatter = await store.getMatter(currentBinding.matterId);
                if (previousMatter && !(await canAccessMatter(req, 'write', previousMatter))) {
                  skipped += 1;
                  continue;
                }
              }
            }
            if (principal?.role === 'user') {
              const allowed = await host.authorizeSession(req, 'reply', session.id);
              if (!allowed) {
                skipped += 1;
                continue;
              }
            }
            plannedSessionIds.push(session.id);
            simulatedAssignedThisBatch.add(session.id);
            // Update simulated state so shared sessions across multiple groups are never double-counted.
            bindingBySession.set(session.id, { matterId: simulatedMatterId });
          }

          if (preExistingMatter) reusedMatters += 1;
          else createdMatters += 1;
          assignedSessions += plannedSessionIds.length;
          skippedSessions += skipped;
          items.push({
            groupKey: group.groupKey,
            source: group.source,
            agent: group.agent,
            kind: group.kind,
            name: group.name,
            action: preExistingMatter ? 'reuse' : 'create',
            ...(preExistingMatter && { matterId: preExistingMatter.id }),
            matterTitle: preExistingMatter?.title ?? group.name,
            assignedCount: plannedSessionIds.length,
            skippedCount: skipped,
            assignedSessionIds: plannedSessionIds,
          });
          continue;
        }

        // Atomic scoped find-or-create: prevents duplicate matters under concurrent imports.
        const { matter: targetMatter, created } = await store.findOrCreateMatterBySourceGroup({
          title: group.name,
          summary: group.suggestedCwd
            ? `Imported from ${group.agent} ${group.kind} (${group.suggestedCwd})`
            : `Imported from ${group.agent} ${group.kind}`,
          ownerId,
          ...(scopeKey && { scopeKey }),
          sourceGroupKey: group.groupKey,
        });
        if (!created) {
          await assertMatterAccess(req, 'write', targetMatter);
          reusedMatters += 1;
        } else {
          createdMatters += 1;
          mutated = true;
        }
        const action: 'create' | 'reuse' = created ? 'create' : 'reuse';

        const newlyAssigned: string[] = [];
        let skipped = 0;
        for (const session of group.sessions) {
          if (await isSessionGroupProtected(host, session.id)) {
            skipped += 1;
            continue;
          }
          if (principal?.role === 'user') {
            const allowed = await host.authorizeSession(req, 'reply', session.id);
            if (!allowed) {
              skipped += 1;
              continue;
            }
          }

          let expectedPreviousMatterId: string | undefined;
          if (reassign) {
            const liveBinding = await store.getBinding(session.id);
            if (liveBinding) {
              if (liveBinding.matterId === targetMatter.id) {
                skipped += 1;
                continue;
              }
              const previousMatter = await store.getMatter(liveBinding.matterId);
              if (previousMatter && !(await canAccessMatter(req, 'write', previousMatter))) {
                skipped += 1;
                continue;
              }
              expectedPreviousMatterId = liveBinding.matterId;
            }
          }

          // Atomic store-level anti-stealing check eliminates TOCTOU races.
          const outcome = await store.assignSessionIfEligible(targetMatter.id, {
            sessionId: session.id,
            role: 'member',
            contextMode: 'organize',
            reassign,
            ...(expectedPreviousMatterId && { expectedPreviousMatterId }),
          });
          if (outcome.status === 'assigned') {
            newlyAssigned.push(session.id);
            bindingBySession.set(session.id, { matterId: targetMatter.id });
            mutated = true;
          } else {
            skipped += 1;
            if (outcome.currentMatterId) {
              bindingBySession.set(session.id, { matterId: outcome.currentMatterId });
            }
          }
        }

        const importedAt = new Date().toISOString();
        await store.upsertMemory(targetMatter.id, {
          key: 'imported_group_source',
          title: 'Imported Local Group Source',
          content: formatImportedGroupSourceMemory({
            group,
            assignedCount: newlyAssigned.length,
            totalSessionCount: group.sessionCount,
            importedAt,
          }),
          updatedBy: principal?.id ?? 'native-group-import',
        });
        emitMemoryUpserted(host, targetMatter);
        mutated = true;

        let habitLearning: LearnMatterHabitsResult | undefined;
        let habitLearningError: string | undefined;
        if (learnHabits) {
          try {
            habitLearning = await triggerMatterHabitLearning({
              host,
              store,
              resolvePierMcp,
              req,
              matter: targetMatter,
              visibleSessions: catalog.sessions,
              input: {
                ...(body.coordinatorAgent && { agent: body.coordinatorAgent }),
                ...(body.coordinatorModel && { model: body.coordinatorModel }),
                ...(body.coordinatorEffort && { effort: body.coordinatorEffort }),
                ...(body.coordinatorProvider && { provider: body.coordinatorProvider }),
                ...(body.maxHistorySessions !== undefined && {
                  maxHistorySessions: body.maxHistorySessions,
                }),
                ...(group.suggestedCwd && { cwd: group.suggestedCwd }),
                ...(group.deviceId &&
                  (!body.coordinatorAgent || body.coordinatorAgent === group.agent) && {
                    deviceId: group.deviceId,
                  }),
                ...(body.locale && { locale: body.locale }),
              },
            });
            if (habitLearning.status === 'started') {
              startedHabitLearners += 1;
              mutated = true;
            }
          } catch (error) {
            habitLearningError =
              error instanceof Error ? error.message : 'Failed to start habit learning coordinator';
          }
        }

        assignedSessions += newlyAssigned.length;
        skippedSessions += skipped;
        items.push({
          groupKey: group.groupKey,
          source: group.source,
          agent: group.agent,
          kind: group.kind,
          name: group.name,
          action,
          matterId: targetMatter.id,
          matterTitle: targetMatter.title,
          assignedCount: newlyAssigned.length,
          skippedCount: skipped,
          assignedSessionIds: newlyAssigned,
          ...(habitLearning && { habitLearning }),
          ...(habitLearningError && { habitLearningError }),
        });
      }

      if (mutated) host.notifyWorkspaceChange();
      return {
        dryRun,
        createdMatters,
        reusedMatters,
        assignedSessions,
        skippedSessions,
        startedHabitLearners,
        items,
      };
    },
  );

  api.post<{ Params: { matterId: string }; Body: LearnMatterHabitsInput }>(
    '/plugins/matters/:matterId/learn-habits',
    {
      schema: {
        params: matterIdParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            agent: { type: 'string', pattern: agentIdPattern.source },
            model: { type: 'string', minLength: 1, maxLength: 128 },
            effort: { type: 'string', minLength: 1, maxLength: 32 },
            provider: { type: 'string', pattern: providerIdPattern.source },
            permissionMode: { type: 'string', minLength: 1, maxLength: 64 },
            cwd: { type: 'string', minLength: 1, maxLength: 4096 },
            deviceId: { type: 'string', minLength: 1, maxLength: 128 },
            maxHistorySessions: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_HABIT_HISTORY_SESSIONS,
            },
            locale: { type: 'string', enum: [...coldStartLocales] },
            requestId: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (req): Promise<LearnMatterHabitsResult> => {
      assertNoMatterGrant(req);
      const matter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'write', matter);
      const result = await triggerMatterHabitLearning({
        host,
        store,
        resolvePierMcp,
        req,
        matter,
        input: req.body ?? {},
      });
      if (result.status === 'started') host.notifyWorkspaceChange();
      return result;
    },
  );
}
