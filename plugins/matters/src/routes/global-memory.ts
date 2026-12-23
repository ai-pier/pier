import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import { matterMemoryKeyPattern } from '../model.ts';
import {
  formatGlobalMemoryUpdatesEnvelope,
  globalMemoryAudiences,
  globalMemoryLimits,
  matchesGlobalMemoryAudience,
  type GlobalMemoryAudience,
  type GlobalMemoryCoordinatorSyncStatus,
  type GlobalMemoryEntry,
  type GlobalMemoryWorkspaceView,
  type UpsertGlobalMemoryInput,
} from '../global-memory-model.ts';
import { computeGlobalMemoryBudget } from '../memory-budget.ts';
import type { MatterRouteContext } from './context.ts';

function parseBoolQuery(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

const keyParams = {
  type: 'object',
  required: ['key'],
  properties: {
    key: { type: 'string', pattern: matterMemoryKeyPattern.source },
  },
};

export function registerGlobalMemoryRoutes(
  api: FastifyInstance,
  { host, store, canAccessMatter, assertNoMatterGrant }: MatterRouteContext,
): void {
  function assertGlobalMemoryRead(req: unknown): void {
    assertNoMatterGrant(req);
  }

  function assertGlobalMemoryWrite(req: unknown): string {
    assertNoMatterGrant(req);
    const principal = host.getRequestPrincipal(req);
    if (principal?.role !== 'admin') {
      throw new PierError('forbidden', '仅管理员可修改全局公共记忆。', 403);
    }
    return principal.id;
  }

  async function buildSyncStatuses(
    req: unknown,
    allEntriesWithTombstones: readonly GlobalMemoryEntry[],
  ): Promise<GlobalMemoryCoordinatorSyncStatus[]> {
    const principal = host.getRequestPrincipal(req);
    if (!principal) return [];
    const isAdmin = principal.role === 'admin';
    const [matters, bindings, syncRows, catalog] = await Promise.all([
      store.listMatters({ includeArchived: false }),
      store.listBindings(),
      store.listSessionGlobalMemorySync(),
      host.listSessionsForRequest(req).catch(() => ({ sessions: [] })),
    ]);
    const activeMatters = new Map<string, (typeof matters)[number]>();
    for (const matter of matters) {
      if (isAdmin || (await canAccessMatter(req, 'read', matter))) {
        activeMatters.set(matter.id, matter);
      }
    }
    const syncBySession = new Map(syncRows.map((s) => [s.sessionId, s]));
    const liveBySession = new Map(catalog.sessions.map((s) => [s.id, s]));
    const hasCollaboratorScope = allEntriesWithTombstones.some(
      (e) => !e.deletedAt && e.audience === 'collaborators',
    );

    const statuses: GlobalMemoryCoordinatorSyncStatus[] = [];
    for (const binding of bindings) {
      if (binding.contextMode !== 'collaborate' || binding.workState === 'archived') continue;
      if (binding.role !== 'coordinator' && !hasCollaboratorScope) continue;
      const matter = activeMatters.get(binding.matterId);
      if (!matter) continue;
      const live = liveBySession.get(binding.sessionId);
      if (!isAdmin && !live) {
        const canReadSession =
          typeof host.authorizeSession === 'function'
            ? await host.authorizeSession(req, 'read', binding.sessionId)
            : false;
        if (!canReadSession) continue;
      }

      const sync = syncBySession.get(binding.sessionId);
      const seenRevision = sync?.seenRevision ?? 0;
      let latestRelevantRevision = 0;
      let pendingCount = 0;
      for (const entry of allEntriesWithTombstones) {
        if (!matchesGlobalMemoryAudience(entry.audience, binding)) continue;
        if (entry.revision > latestRelevantRevision) {
          latestRelevantRevision = entry.revision;
        }
        if (entry.revision > seenRevision) {
          pendingCount += 1;
        }
      }
      const running =
        live?.activity?.state === 'running' || live?.activity?.state === 'waiting-approval';

      statuses.push({
        sessionId: binding.sessionId,
        sessionTitle: live?.title || binding.sessionId,
        matterId: matter.id,
        matterTitle: matter.title,
        role: binding.role,
        contextMode: binding.contextMode,
        workState: binding.workState,
        seenRevision,
        latestRelevantRevision,
        pendingCount,
        synced: pendingCount === 0,
        running,
        ...(live?.updatedAt ? { updatedAt: live.updatedAt } : {}),
      });
    }

    statuses.sort(
      (a, b) =>
        Number(a.synced) - Number(b.synced) ||
        Number(b.running) - Number(a.running) ||
        Number(b.role === 'coordinator') - Number(a.role === 'coordinator') ||
        a.matterTitle.localeCompare(b.matterTitle) ||
        a.sessionId.localeCompare(b.sessionId),
    );
    return statuses;
  }

  async function notifyRunningMatchingSessions(
    entry: GlobalMemoryEntry,
    latestRevision: number,
  ): Promise<string[]> {
    const [matters, bindings, catalog] = await Promise.all([
      store.listMatters({ includeArchived: false }),
      store.listBindings(),
      host.listSessions().catch(() => ({ sessions: [] })),
    ]);
    const activeMatterIds = new Set(matters.map((m) => m.id));
    const liveBySession = new Map(catalog.sessions.map((s) => [s.id, s]));
    const notified: string[] = [];

    for (const binding of bindings) {
      if (binding.workState === 'archived' || !activeMatterIds.has(binding.matterId)) continue;
      if (!matchesGlobalMemoryAudience(entry.audience, binding)) continue;
      const live = liveBySession.get(binding.sessionId);
      const isRunning =
        live?.activity?.state === 'running' || live?.activity?.state === 'waiting-approval';
      if (!isRunning) continue;

      const sync = await store.getSessionGlobalMemorySync(binding.sessionId);
      const baselineRev = sync?.seenRevision ?? 0;
      const deltas = (await store.listGlobalMemoryChangesSince(baselineRev, latestRevision)).filter(
        (item) => matchesGlobalMemoryAudience(item.audience, binding),
      );
      if (!deltas.length) continue;

      const ownKeys = new Set((await store.memory.list(binding.matterId)).map((m) => m.key));
      const envelope = formatGlobalMemoryUpdatesEnvelope({
        deltas,
        latestRevision,
        hasMcp: true,
        localOverrideKeys: ownKeys,
      });
      const requestId = randomUUID();
      try {
        await host.sendSystemMessage(binding.sessionId, envelope, requestId);
        await store.markSessionGlobalMemorySeen(
          binding.sessionId,
          latestRevision,
          requestId,
          baselineRev,
        );
        notified.push(binding.sessionId);
      } catch (error) {
        host.log('warn', 'pier.matters.global_memory_urgent_notify_failed', {
          sessionId: binding.sessionId,
          key: entry.key,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return notified;
  }

  api.get<{ Querystring: { includeDeleted?: string; audience?: GlobalMemoryAudience } }>(
    '/plugins/matters/global-memory',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            includeDeleted: { type: 'string', enum: ['0', '1', 'true', 'false'] },
            audience: { type: 'string', enum: [...globalMemoryAudiences] },
          },
        },
      },
    },
    async (req): Promise<GlobalMemoryWorkspaceView> => {
      assertGlobalMemoryRead(req);
      const includeDeleted = parseBoolQuery(req.query.includeDeleted);
      const [latestRevision, entries, allWithTombstones] = await Promise.all([
        store.getGlobalMemoryRevision(),
        store.listGlobalMemories({
          includeDeleted,
          ...(req.query.audience && { audience: req.query.audience }),
        }),
        store.listGlobalMemories({ includeDeleted: true }),
      ]);
      const syncStatuses = await buildSyncStatuses(req, allWithTombstones);
      return {
        latestRevision,
        entries,
        syncStatuses,
        budget: computeGlobalMemoryBudget(entries),
      };
    },
  );

  api.get<{ Params: { key: string }; Querystring: { includeDeleted?: string } }>(
    '/plugins/matters/global-memory/:key',
    {
      schema: {
        params: keyParams,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            includeDeleted: { type: 'string', enum: ['0', '1', 'true', 'false'] },
          },
        },
      },
    },
    async (req): Promise<{ entry: GlobalMemoryEntry; latestRevision: number }> => {
      assertGlobalMemoryRead(req);
      const includeDeleted = parseBoolQuery(req.query.includeDeleted);
      const entry = await store.getGlobalMemory(req.params.key, { includeDeleted });
      if (!entry) {
        throw new PierError('global_memory_not_found', '未找到指定的全局公共记忆条目。', 404);
      }
      return { entry, latestRevision: await store.getGlobalMemoryRevision() };
    },
  );

  api.put<{
    Params: { key: string };
    Body: Omit<UpsertGlobalMemoryInput, 'key'> & { notifyRunning?: boolean };
  }>(
    '/plugins/matters/global-memory/:key',
    {
      schema: {
        params: keyParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['title', 'content'],
          properties: {
            title: { type: 'string', minLength: 1, maxLength: globalMemoryLimits.titleChars },
            summary: { type: 'string', maxLength: globalMemoryLimits.summaryChars },
            content: { type: 'string', minLength: 1, maxLength: globalMemoryLimits.contentChars },
            audience: { type: 'string', enum: [...globalMemoryAudiences] },
            updatedBy: { type: 'string', maxLength: globalMemoryLimits.updatedByChars },
            notifyRunning: { type: 'boolean' },
          },
        },
      },
    },
    async (req) => {
      const actor = assertGlobalMemoryWrite(req);
      const { notifyRunning, updatedBy: clientUpdatedBy, ...rest } = req.body;
      const serverActor = actor.trim();
      const entry = await store.upsertGlobalMemory({
        key: req.params.key,
        ...rest,
        updatedBy: serverActor || clientUpdatedBy?.trim() || 'admin',
      });
      const latestRevision = await store.getGlobalMemoryRevision();
      const notifiedSessions = notifyRunning
        ? await notifyRunningMatchingSessions(entry, latestRevision)
        : [];
      host.notifyWorkspaceChange();
      return { entry, latestRevision, notifiedSessions };
    },
  );

  api.delete<{ Params: { key: string }; Querystring: { notifyRunning?: string } }>(
    '/plugins/matters/global-memory/:key',
    {
      schema: {
        params: keyParams,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            notifyRunning: { type: 'string', enum: ['0', '1', 'true', 'false'] },
          },
        },
      },
    },
    async (req) => {
      const actor = assertGlobalMemoryWrite(req);
      const result = await store.deleteGlobalMemory(req.params.key, actor);
      if (!result.deleted || !result.entry) {
        throw new PierError('global_memory_not_found', '未找到指定的全局公共记忆条目。', 404);
      }
      const latestRevision = await store.getGlobalMemoryRevision();
      const notifiedSessions = parseBoolQuery(req.query.notifyRunning)
        ? await notifyRunningMatchingSessions(result.entry, latestRevision)
        : [];
      host.notifyWorkspaceChange();
      return {
        deleted: true,
        key: result.entry.key,
        entry: result.entry,
        latestRevision,
        notifiedSessions,
      };
    },
  );
}
