import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { SessionCreatedInfo } from '@ai-pier/core/plugin';
import type { MattersStoreLike } from './store-types.ts';
import { isPilotCoordinator } from './coordinator.ts';
import { isSessionGroupProtected } from './session-protection.ts';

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
 * inherits grouping and open delegation chains. A Pilot can also switch
 * runtimes before joining a matter. Replaying a notification is idempotent.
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

  // Only an actual Pilot handoff enrolls a successor. A manual coordinator
  // binding alone must not change worktree defaults on the next human turn.
  async function inheritPilot() {
    if (
      info.deviceId ||
      info.pierMcp === 'read' ||
      info.pluginData?.matters ||
      !info.sourceSessionId
    )
      return;
    const settings = await store.getSettings();
    if (!settings.autoGroupEnabled) return;
    const source = await store.getCoordinator(info.sourceSessionId);
    if (!isPilotCoordinator(source) || (await store.getCoordinator(newSessionId))) return;
    await store.putCoordinator({
      sessionId: newSessionId,
      entryId: info.requestId,
      cwd: info.cwd,
      hasMcp: !!info.pierMcp,
    });
    return true;
  }

  const sourceBinding = await store.getBinding(sourceSessionId);
  if (!sourceBinding) {
    if (info.lineageKind === 'switch-runtime' && (await inheritPilot()))
      return { ...empty, inherited: true, role: 'coordinator' };
    return empty;
  }

  const existingBinding = await store.getBinding(newSessionId);
  const links = await store.sessionBindings(sourceSessionId);
  const transferable = links.filter((b) => b.role === 'coordinator' && b.workState === 'active');
  // Transfer the focused link first. A retry continues after the last committed handover.
  if (
    links.length > 1 &&
    transferable.length &&
    (!existingBinding || links.some((b) => b.handedOverTo === newSessionId))
  ) {
    let supervisorDelegations = 0;
    for (const link of transferable) {
      if ((await store.requireMatter(link.matterId)).status !== 'active') continue;
      const moved = await store.handoverCoordinator(link.matterId, {
        fromSessionId: sourceSessionId,
        toSessionId: newSessionId,
        contextMode: link.contextMode,
        preserveFocus: true,
        skipSessionGroupSync: true,
      });
      supervisorDelegations += moved.transferredDelegations.length;
    }
    if ((await store.getBinding(newSessionId))?.role === 'coordinator') await inheritPilot();
    await wakeOpenSupervisors(store, wake, newSessionId);
    host.notifyWorkspaceChange();
    return {
      ...empty,
      inherited: true,
      replayed: Boolean(existingBinding),
      role: 'coordinator',
      matterId: sourceBinding.matterId,
      supervisorDelegations,
    };
  }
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
  if (await isSessionGroupProtected(host, newSessionId)) {
    return {
      inherited: false,
      replayed: false,
      supervisorDelegations: 0,
      childDelegations: 0,
    };
  }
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
      skipSessionGroupSync: true,
    });
    handoverSupervisorDelegations = handover.transferredDelegations.length;
    await inheritPilot();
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
