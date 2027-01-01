import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import { executeCoordinatorHandover, type HandoverWake } from './handover.ts';
import { assertSessionGroupable } from './session-protection.ts';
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

export function registerMatterSessionGroupBridge(
  host: PierPluginServerHost,
  store: MattersStoreLike,
  wake: HandoverWake,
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
      async beforeSwitch(ctx) {
        const inFlight = getInFlightSessionGroupSync(host);
        const key = sessionGroupSyncKey(ctx.fromSessionId, ctx.toSessionId);
        if (inFlight.has(key)) return;

        const bindings = await store.sessionBindings(ctx.fromSessionId);
        const coordBindings = bindings.filter(
          (b) => b.role === 'coordinator' && b.workState === 'active',
        );
        if (coordBindings.length === 0) return;

        const activeMatterIds: string[] = [];
        for (const binding of coordBindings) {
          const matter = await store.getMatter(binding.matterId);
          if (matter && matter.status === 'active') {
            activeMatterIds.push(matter.id);
          }
        }
        if (activeMatterIds.length === 0) return;

        await assertSessionGroupable(host, ctx.toSessionId);

        inFlight.add(key);
        try {
          for (const matterId of activeMatterIds) {
            await executeCoordinatorHandover({ store, host, wake }, matterId, {
              fromSessionId: ctx.fromSessionId,
              toSessionId: ctx.toSessionId,
              notify: false,
              ...(ctx.reason ? { note: `session_group_switch:${ctx.reason}` } : {}),
              ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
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
