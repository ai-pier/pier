import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { Delegation } from './model.ts';

export function emitDelegation(
  host: PierPluginServerHost,
  d: Delegation,
  event:
    | { type: 'delegation.dispatched'; agent?: string; provider?: string; isMixedRuntime?: boolean }
    | { type: 'delegation.followup' }
    | { type: 'delegation.escalated' },
) {
  host.emitPluginEvent({
    type: event.type,
    resourceId: d.id,
    sessionId: d.childSessionId,
    payload: {
      matterId: d.matterId,
      delegationId: d.id,
      childSessionId: d.childSessionId,
      supervisorSessionId: d.supervisorSessionId,
      ...(event.type === 'delegation.escalated'
        ? { escalationRevision: d.escalation?.escalationRevision ?? d.reviewRev }
        : { maxAutoRounds: d.maxAutoRounds }),
      ...(event.type === 'delegation.followup' && { round: d.autoRounds }),
      ...(event.type === 'delegation.dispatched' && {
        ...(event.agent && { agent: event.agent }),
        ...(event.provider && { provider: event.provider }),
        ...(event.isMixedRuntime !== undefined && { isMixedRuntime: event.isMixedRuntime }),
        isCrossDevice: !!d.deviceId,
      }),
    },
  });
}

export function emitMemoryUpserted(host: PierPluginServerHost, matterId: string) {
  host.emitPluginEvent({ type: 'memory.upserted', resourceId: matterId, payload: { matterId } });
}
