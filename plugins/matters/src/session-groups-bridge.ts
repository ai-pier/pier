import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import { executeCoordinatorHandover, type HandoverWake } from './handover.ts';
import type { HandoverCoordinatorInput } from './handover-types.ts';
import type { Matter, MatterGrantSummary } from './model.ts';
import { assertSessionGroupable } from './session-protection.ts';
import { assertNoHandoverCycles } from './store-handover-helpers.ts';
import type { MatterSessionGroupPendingSync } from './store-session-group-sync.ts';
import type { MattersStoreLike } from './store-types.ts';

const inFlightSyncByHost = new WeakMap<PierPluginServerHost, Set<string>>();

export function getInFlightSessionGroupSync(host: PierPluginServerHost): Set<string> {
  let set = inFlightSyncByHost.get(host);
  if (!set) {
    set = new Set<string>();
    inFlightSyncByHost.set(host, set);
  }
  return set;
}

export function sessionGroupSyncKey(fromSessionId: string, toSessionId: string): string {
  return `${fromSessionId}=>${toSessionId}`;
}

async function listActiveCoordinatorMatters(
  store: MattersStoreLike,
  sessionId: string,
): Promise<Matter[]> {
  const bindings = await store.sessionBindings(sessionId);
  const coordBindings = bindings.filter(
    (b) => b.role === 'coordinator' && b.workState === 'active',
  );
  const matters: Matter[] = [];
  for (const binding of coordBindings) {
    const matter = await store.getMatter(binding.matterId);
    if (matter && matter.status === 'active') {
      matters.push(matter);
    }
  }
  return matters;
}

async function extractBearerToken(req: unknown): Promise<string | undefined> {
  if (!req || typeof req !== 'object') return undefined;
  const headers = (req as { headers?: Record<string, unknown> }).headers;
  const auth = typeof headers?.authorization === 'string' ? headers.authorization : '';
  if (!auth.startsWith('Bearer ')) return undefined;
  const token = auth.slice(7).trim();
  return token || undefined;
}

async function assertMatterWriteForGroupSwitch(
  host: PierPluginServerHost,
  store: MattersStoreLike,
  req: unknown,
  matters: readonly Matter[],
  matterGrants?: WeakMap<object, MatterGrantSummary>,
): Promise<void> {
  if (req && typeof req === 'object') {
    if (matterGrants?.has(req)) {
      throw new PierError(
        'matter_access_denied',
        '当前事项授权令牌无权通过会话组切换事项主控。',
        403,
      );
    }
    const bearer = await extractBearerToken(req);
    if (bearer && (await store.resolveMatterGrant(bearer))) {
      throw new PierError(
        'matter_access_denied',
        '当前事项授权令牌无权通过会话组切换事项主控。',
        403,
      );
    }
  }

  for (const matter of matters) {
    const allowed = await host.authorizeResource(req, 'write', {
      type: 'matter',
      id: matter.id,
      ...(matter.ownerId !== undefined && { ownerId: matter.ownerId }),
      ...(matter.scopeKey !== undefined && { scopeKey: matter.scopeKey }),
    });
    if (!allowed) {
      throw new PierError('matter_access_denied', '无权操作该会话所属事项。', 403);
    }
  }
}

/**
 * Read-only precheck before committing a Matters coordinator handover to verify that
 * outgoing and incoming coordinators do not span two distinct existing session groups.
 */
export async function precheckMatterSessionGroupHandover(
  host: PierPluginServerHost,
  store: MattersStoreLike,
  matterId: string,
  input: HandoverCoordinatorInput,
): Promise<void> {
  if (!host.sessionGroups) return;
  const bindings = await store.listBindings(matterId);
  const outgoingIds = input.fromSessionId
    ? [input.fromSessionId]
    : bindings
        .filter(
          (b) =>
            b.role === 'coordinator' &&
            b.workState !== 'archived' &&
            b.sessionId !== input.toSessionId,
        )
        .map((b) => b.sessionId);
  const demotedIds = outgoingIds.filter((id) => id !== input.toSessionId);
  if (demotedIds.length === 0) return;

  const inFlight = getInFlightSessionGroupSync(host);
  const keys = demotedIds.map((fromId) => sessionGroupSyncKey(fromId, input.toSessionId));
  if (keys.some((k) => inFlight.has(k))) return;

  const distinctGroups = new Set<string>();
  for (const sid of [...demotedIds, input.toSessionId]) {
    const group = await host.sessionGroups.getBySessionId(sid);
    if (group) distinctGroups.add(group.groupId);
  }
  if (distinctGroups.size > 1) {
    throw new PierError(
      'session_group_member_conflict',
      '交接双方分属不同的逻辑会话组，请先拆出后再执行事项主控交接。',
      409,
    );
  }
}

async function applyPendingMatterSessionGroupSync(
  host: PierPluginServerHost,
  store: MattersStoreLike,
  record: MatterSessionGroupPendingSync,
): Promise<boolean> {
  if (!host.sessionGroups) return true;
  const demotedIds = record.demotedSessionIds.filter((id) => id !== record.toSessionId);
  if (demotedIds.length === 0) {
    await store.markSessionGroupSyncCompleted?.(record.operationId);
    return true;
  }

  const inFlight = getInFlightSessionGroupSync(host);
  const keys = demotedIds.map((fromId) => sessionGroupSyncKey(fromId, record.toSessionId));
  if (keys.some((k) => inFlight.has(k))) return false;

  for (const k of keys) inFlight.add(k);
  try {
    let existingGroup = undefined;
    for (const fromId of demotedIds) {
      existingGroup = await host.sessionGroups.getBySessionId(fromId);
      if (existingGroup) break;
    }
    if (!existingGroup) {
      existingGroup = await host.sessionGroups.getBySessionId(record.toSessionId);
    }
    const memberSessionIds = existingGroup
      ? [
          ...existingGroup.memberSessionIds,
          ...demotedIds.filter((id) => !existingGroup!.memberSessionIds.includes(id)),
          record.toSessionId,
        ]
      : [...demotedIds, record.toSessionId];
    const initialActive = existingGroup
      ? existingGroup.activeSessionId
      : demotedIds.length === 1
        ? demotedIds[0]!
        : record.toSessionId;
    await host.sessionGroups.createOrJoin({
      ...(existingGroup ? { groupId: existingGroup.groupId } : {}),
      title: record.matterTitle,
      activeSessionId: initialActive,
      memberSessionIds,
      activateSessionId: record.toSessionId,
      reason: record.reason,
      requestId: record.operationId,
      internalSystem: true,
    });
    await store.markSessionGroupSyncCompleted?.(record.operationId);
    return true;
  } catch (error) {
    host.log('warn', 'pier.matters.session_group_sync_failed', {
      matterId: record.matterId,
      operationId: record.operationId,
      toSessionId: record.toSessionId,
      code: error instanceof PierError ? error.code : 'session_group_sync_failed',
    });
    return false;
  } finally {
    for (const k of keys) inFlight.delete(k);
  }
}

export async function consumePendingMatterSessionGroupSync(
  host: PierPluginServerHost,
  store: MattersStoreLike,
  record: MatterSessionGroupPendingSync,
): Promise<boolean> {
  return applyPendingMatterSessionGroupSync(host, store, record);
}

export async function reconcilePendingMatterSessionGroupSyncs(
  host: PierPluginServerHost,
  store: MattersStoreLike,
  filterMatterId?: string,
): Promise<number> {
  if (!host.sessionGroups || !store.listPendingSessionGroupSyncs) return 0;
  const allPending = await store.listPendingSessionGroupSyncs();
  const pending = filterMatterId
    ? allPending.filter((record) => record.matterId === filterMatterId)
    : allPending;
  let completed = 0;
  for (const record of pending) {
    const matter = await store.getMatter(record.matterId);
    const currentBinding = matter
      ? await store.getBinding(record.toSessionId, record.matterId)
      : undefined;
    const stillActiveCoordinator =
      matter?.status === 'active' &&
      currentBinding?.role === 'coordinator' &&
      currentBinding.workState === 'active';
    if (!stillActiveCoordinator) {
      await store.markSessionGroupSyncCompleted?.(record.operationId);
      completed += 1;
      continue;
    }
    if (await applyPendingMatterSessionGroupSync(host, store, record)) {
      completed += 1;
    }
  }
  return completed;
}

export async function syncMatterHandoverToSessionGroup(
  host: PierPluginServerHost,
  store: MattersStoreLike,
  input: {
    matterId: string;
    matterTitle: string;
    demotedSessionIds: readonly string[];
    toSessionId: string;
    reason?: string;
    requestId?: string;
  },
): Promise<void> {
  if (!host.sessionGroups) return;
  const demotedIds = input.demotedSessionIds.filter((id) => id !== input.toSessionId);
  if (demotedIds.length === 0) return;

  const inFlight = getInFlightSessionGroupSync(host);
  const keys = demotedIds.map((fromId) => sessionGroupSyncKey(fromId, input.toSessionId));
  if (keys.some((k) => inFlight.has(k))) return;

  const operationId = input.requestId?.trim() || randomUUID();
  const reason = input.reason ?? 'matter_handover';
  const record: MatterSessionGroupPendingSync = store.recordPendingSessionGroupSync
    ? await store.recordPendingSessionGroupSync({
        operationId,
        matterId: input.matterId,
        matterTitle: input.matterTitle,
        demotedSessionIds: demotedIds,
        toSessionId: input.toSessionId,
        reason,
      })
    : {
        operationId,
        matterId: input.matterId,
        matterTitle: input.matterTitle,
        demotedSessionIds: demotedIds,
        toSessionId: input.toSessionId,
        reason,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
  await applyPendingMatterSessionGroupSync(host, store, record);
}

export function registerMatterSessionGroupBridge(
  host: PierPluginServerHost,
  store: MattersStoreLike,
  wake: HandoverWake,
  options?: { matterGrants?: WeakMap<object, MatterGrantSummary> },
): Array<() => void> {
  const unsubscribes: Array<() => void> = [];

  if (host.registerLogicalTargetResolver) {
    const offResolver = host.registerLogicalTargetResolver(
      'matter',
      async (matterId, rawTarget) => {
        const matter = await store.getMatter(matterId);
        if (!matter || matter.status !== 'active') {
          throw new PierError('matter_not_found', '目标事项不存在或已归档。', 404);
        }
        const bindings = await store.listBindings(matterId);
        const activeCoordinators = bindings.filter(
          (b) => b.role === 'coordinator' && b.workState !== 'archived',
        );
        if (activeCoordinators.length === 0) {
          throw new PierError('coordinator_unavailable', '目标事项当前无活跃主控。', 409);
        }
        if (activeCoordinators.length > 1) {
          throw new PierError('ambiguous_coordinator', '目标事项存在多个活跃主控。', 409);
        }
        return {
          targetSessionId: activeCoordinators[0]!.sessionId,
          logicalTarget: rawTarget,
          reason: 'matter_lead',
        };
      },
    );
    unsubscribes.push(offResolver);
  }

  if (host.registerSessionGroupSwitchHook) {
    const offSwitchHook = host.registerSessionGroupSwitchHook({
      /** Strictly read-only pre-commit guard: zero DB mutations in beforeSwitch. */
      async beforeSwitch(ctx) {
        const inFlight = getInFlightSessionGroupSync(host);
        const key = sessionGroupSyncKey(ctx.fromSessionId, ctx.toSessionId);
        if (inFlight.has(key)) {
          return { authorizedScope: { restrictedToMatterIds: [] } };
        }

        const affectedMatters = await listActiveCoordinatorMatters(store, ctx.fromSessionId);
        if (affectedMatters.length === 0) {
          return { authorizedScope: { restrictedToMatterIds: [] } };
        }

        await assertSessionGroupable(host, ctx.toSessionId);

        const targetBindings = await store.sessionBindings(ctx.toSessionId);
        if (ctx.authRequest !== undefined) {
          const mattersToAuthorize = new Map<string, Matter>(affectedMatters.map((m) => [m.id, m]));
          for (const binding of targetBindings) {
            if (mattersToAuthorize.has(binding.matterId)) continue;
            const targetMatter = await store.getMatter(binding.matterId);
            if (targetMatter) {
              mattersToAuthorize.set(targetMatter.id, targetMatter);
            }
          }
          await assertMatterWriteForGroupSwitch(
            host,
            store,
            ctx.authRequest,
            [...mattersToAuthorize.values()],
            options?.matterGrants,
          );
        }

        // Read-only domain invariant checks (archived target & delegation cycle prevention)
        // run before SessionGroup commits so invalid handovers abort cleanly with zero side effects.
        const allOpenDelegations = await store.listDelegations({ onlyOpen: true });
        for (const matter of affectedMatters) {
          const targetInMatter = targetBindings.find((b) => b.matterId === matter.id);
          if (targetInMatter && targetInMatter.workState === 'archived') {
            throw new PierError(
              'invalid_handover_target',
              '目标会话已归档，无法接任事项主控。',
              409,
            );
          }
          const subtree = await store.subtreeIds(matter.id);
          const openInSubtree = allOpenDelegations.filter((d) => subtree.has(d.matterId));
          const transferRows = openInSubtree.filter(
            (d) => d.supervisorSessionId === ctx.fromSessionId,
          );
          assertNoHandoverCycles(ctx.toSessionId, transferRows, openInSubtree);
        }

        // Bind post-commit handover strictly to the exact matters checked & authorized at precheck (P0-1).
        return {
          authorizedScope: {
            restrictedToMatterIds: affectedMatters.map((m) => m.id),
          },
        };
      },

      /** Post-commit idempotent handover synchronized via durable operationId & authorizedScope. */
      async onSwitched(ctx) {
        const inFlight = getInFlightSessionGroupSync(host);
        const key = sessionGroupSyncKey(ctx.fromSessionId, ctx.toSessionId);
        if (inFlight.has(key)) return;

        const rawWhitelist = ctx.authorizedScope?.restrictedToMatterIds;
        if (!Array.isArray(rawWhitelist)) {
          // Fail closed (P0-1): never expand missing/legacy authorizedScope into handing over
          // all active coordinator matters.
          host.log('warn', 'pier.matters.session_group_missing_authorized_scope', {
            groupId: ctx.groupId,
            operationId: ctx.operationId,
            fromSessionId: ctx.fromSessionId,
            toSessionId: ctx.toSessionId,
          });
          return;
        }
        const restrictedIds = new Set(
          rawWhitelist.filter((id): id is string => typeof id === 'string' && id.length > 0),
        );
        if (restrictedIds.size === 0) return;

        const currentMatters = await listActiveCoordinatorMatters(store, ctx.fromSessionId);
        const affectedMatters = currentMatters.filter((m) => restrictedIds.has(m.id));
        if (affectedMatters.length === 0) return;

        await assertSessionGroupable(host, ctx.toSessionId);

        inFlight.add(key);
        try {
          for (const matter of affectedMatters) {
            await executeCoordinatorHandover({ store, host, wake }, matter.id, {
              fromSessionId: ctx.fromSessionId,
              toSessionId: ctx.toSessionId,
              notify: false,
              ...(ctx.reason ? { note: `session_group_switch:${ctx.reason}` } : {}),
              requestId: ctx.operationId,
              skipSessionGroupSync: true,
            });
          }
        } finally {
          inFlight.delete(key);
        }
      },
    });
    unsubscribes.push(offSwitchHook);
  }

  return unsubscribes;
}
