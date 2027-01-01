import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  matterLimits,
  type EffectiveMatterMemory,
  type Matter,
  type MatterDelegation,
  type MatterSessionRole,
} from './model.ts';
import { resolveParentAlertHandling } from './parent-escalation-format.ts';
import type { MattersStoreLike } from './store-types.ts';

function delegationMetadata(d: MatterDelegation) {
  return {
    resourceId: d.id,
    sessionId: d.childSessionId,
    payload: {
      matterId: d.matterId,
      delegationId: d.id,
      childSessionId: d.childSessionId,
      supervisorSessionId: d.supervisorSessionId,
    },
  };
}

export function emitDispatched(
  host: PierPluginServerHost,
  d: MatterDelegation,
  agent?: string,
  provider?: string,
) {
  const { payload, ...ids } = delegationMetadata(d);
  host.emitPluginEvent({
    type: 'delegation.dispatched',
    ...ids,
    payload: {
      ...payload,
      ...(agent && { agent }),
      ...(provider && { provider }),
      maxAutoRounds: d.maxAutoRounds,
    },
  });
}

export function emitFollowup(host: PierPluginServerHost, d: MatterDelegation) {
  const { payload, ...ids } = delegationMetadata(d);
  host.emitPluginEvent({
    type: 'delegation.followup',
    ...ids,
    payload: { ...payload, round: d.autoRounds, maxAutoRounds: d.maxAutoRounds },
  });
}

export async function emitTransition(
  host: PierPluginServerHost,
  store: MattersStoreLike,
  type: 'delegation.escalated' | 'delegation.completed' | 'delegation.cancelled',
  d: MatterDelegation,
  trigger?:
    | 'session_archived'
    | 'session_marked_done'
    | 'session_unassigned'
    | 'supervisor_review_turn_idle',
) {
  const matter = await store.getMatter(d.matterId);
  const { payload, ...ids } = delegationMetadata(d);
  const parentAlertFact =
    type === 'delegation.escalated'
      ? await resolveParentAlertHandling(store, d, { host })
      : undefined;
  host.emitPluginEvent({
    type,
    ...ids,
    ...(matter?.ownerId && { ownerId: matter.ownerId }),
    payload: {
      ...payload,
      status: d.status,
      ...(type === 'delegation.escalated' && {
        escalationRevision: d.escalationRevision,
        ...parentAlertFact,
      }),
      ...(trigger && { trigger }),
    },
  });
}

export function emitMemoryUpserted(host: PierPluginServerHost, matter: Matter) {
  host.emitPluginEvent({
    type: 'memory.upserted',
    resourceId: matter.id,
    ...(matter.ownerId && { ownerId: matter.ownerId }),
    payload: { matterId: matter.id },
  });
}

// Count only the distinct pointers that fit in the envelope, in its existing order.
export function memoryPointers(memory: EffectiveMatterMemory) {
  const keys = new Set(memory.ancestors.flatMap((g) => g.entries.map((e) => e.key)));
  const inheritedCount = Math.min(keys.size, matterLimits.envelopeMemoryKeys);
  for (const entry of memory.own) keys.add(entry.key);
  const memoryKeys = [...keys].slice(0, matterLimits.envelopeMemoryKeys);
  return {
    memoryKeys,
    counts: {
      inheritedCount,
      ownCount: memoryKeys.length - inheritedCount,
      totalCount: memoryKeys.length,
    },
  };
}

export type MemoryCounts = ReturnType<typeof memoryPointers>['counts'];

export function emitMemoryInjected(
  host: PierPluginServerHost,
  sessionId: string,
  matterId: string,
  role: MatterSessionRole,
  counts: MemoryCounts,
) {
  if (!counts.totalCount) return;
  host.emitPluginEvent({
    type: 'memory.injected',
    resourceId: matterId,
    sessionId,
    payload: { matterId, role, ...counts },
  });
}
