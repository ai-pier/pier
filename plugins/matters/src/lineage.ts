import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { SessionCreatedInfo } from '@ai-pier/core/plugin';
import type { MattersStoreLike } from './store-types.ts';

export interface LineageWake {
  scheduleFlush(supervisorSessionId: string): void;
}

export interface LineageInheritanceDeps {
  store: MattersStoreLike;
  host: PierPluginServerHost;
  wake?: LineageWake;
}

export interface LineageInheritanceResult {
  inherited: boolean;
  replayed: boolean;
  matterId?: string;
  role?: 'coordinator' | 'member';
  supervisorDelegations: number;
  childDelegations: number;
}

/**
 * Generic source-session lineage inheritance for matters. Core only carries
 * `sourceSessionId`; this module decides how a fork/runtime-switch successor
 * inherits grouping and open delegation chains. It is a no-op when the source
 * belongs to no matter, and every mutation is idempotent so synchronous
 * notification and durable journal replay can both run.
 */
export async function inheritSessionLineage(
  deps: LineageInheritanceDeps,
  info: SessionCreatedInfo,
): Promise<LineageInheritanceResult> {
  const { store, host, wake } = deps;
  const sourceSessionId = info.sourceSessionId;
  const newSessionId = info.sessionId;
  const empty: LineageInheritanceResult = {
    inherited: false,
    replayed: false,
    supervisorDelegations: 0,
    childDelegations: 0,
  };
  if (!sourceSessionId || !newSessionId || sourceSessionId === newSessionId) return empty;

  const sourceBinding = await store.getBinding(sourceSessionId);
  // Source is not part of any matter: no membership or delegation to inherit.
  if (!sourceBinding) return empty;

  const existingBinding = await store.getBinding(newSessionId);
  if (existingBinding) {
    // Either a previous sync/replay run completed the handoff, or pluginData
    // bound the successor explicitly. Rebinding is a conditional no-op once the
    // open rows already point at the successor, and never downgrades roles.
    const counts = await store.reassignSessionLineage(sourceSessionId, newSessionId);
    await wakeOpenSupervisors(store, wake, newSessionId);
    host.notifyWorkspaceChange();
    return {
      inherited: true,
      replayed: true,
      matterId: existingBinding.matterId,
      role: existingBinding.role,
      ...counts,
    };
  }

  const contextMode = sourceBinding.contextMode;
  let role: 'coordinator' | 'member';
  let handoverSupervisorDelegations = 0;
  if (sourceBinding.role === 'coordinator') {
    role = 'coordinator';
    // Reuse the single-transaction coordinator handover primitive so role swap
    // and open delegation rebinding in the source matter stay atomic.
    const handover = await store.handoverCoordinator(sourceBinding.matterId, {
      toSessionId: newSessionId,
      fromSessionId: sourceSessionId,
      contextMode,
    });
    handoverSupervisorDelegations = handover.transferredDelegations.length;
  } else {
    role = 'member';
    await store.assignSession(sourceBinding.matterId, {
      sessionId: newSessionId,
      role: 'member',
      contextMode,
    });
  }

  const lineageCounts = await store.reassignSessionLineage(sourceSessionId, newSessionId);
  const counts = {
    supervisorDelegations: handoverSupervisorDelegations + lineageCounts.supervisorDelegations,
    childDelegations: lineageCounts.childDelegations,
  };
  await wakeOpenSupervisors(store, wake, newSessionId);

  host.emitPluginEvent({
    type: 'matter.session_lineage_inherited',
    resourceId: sourceBinding.matterId,
    sessionId: newSessionId,
    payload: {
      matterId: sourceBinding.matterId,
      sourceSessionId,
      newSessionId,
      lineageKind: info.lineageKind ?? 'fork',
      role,
      demotedSource: sourceBinding.role === 'coordinator',
      supervisorDelegations: counts.supervisorDelegations,
      childDelegations: counts.childDelegations,
      requestId: info.requestId,
    },
  });
  host.notifyWorkspaceChange();
  return {
    inherited: true,
    replayed: false,
    matterId: sourceBinding.matterId,
    role,
    ...counts,
  };
}

async function wakeOpenSupervisors(
  store: MattersStoreLike,
  wake: LineageWake | undefined,
  newSessionId: string,
): Promise<void> {
  if (!wake) return;
  // Coordinator handoff: the successor is itself the supervisor of the moved rows.
  wake.scheduleFlush(newSessionId);
  // Child handoff: nudge each still-open supervisor so callback chains resume
  // against the rebound child session.
  const delegations = await store.listDelegations({ childSessionId: newSessionId, onlyOpen: true });
  for (const delegation of delegations) wake.scheduleFlush(delegation.supervisorSessionId);
}
