import { randomUUID } from 'node:crypto';
import { PierError, type Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import { memoryPointers } from './events.ts';
import type { MatterSessionBinding } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';
import {
  formatHandoverCard,
  formatHandoverOldCoordinatorNotice,
  handoverLimits,
  type HandoverCoordinatorInput,
  type HandoverCoordinatorResult,
  type HandoverNotificationStatus,
} from './handover-types.ts';

export interface HandoverWake {
  scheduleFlush(supervisorSessionId: string, delayMs?: number): void;
}

export interface CoordinatorHandoverDeps {
  store: MattersStoreLike;
  host: PierPluginServerHost;
  wake?: HandoverWake;
}

/**
 * Guardrail preventing a demoted coordinator from blind-dispatching after
 * coordinator ownership has been handed over to another active coordinator.
 */
export function assertNotDemotedCoordinator(
  bindings: readonly MatterSessionBinding[],
  candidateSessionIds: Iterable<string>,
): void {
  const activeCoordinators = bindings.filter(
    (b) => b.role === 'coordinator' && b.workState !== 'archived',
  );
  if (activeCoordinators.length === 0) return;

  const bySession = new Map(bindings.map((b) => [b.sessionId, b]));
  for (const candidateId of candidateSessionIds) {
    const binding = bySession.get(candidateId);
    if (binding && binding.role !== 'coordinator' && Boolean(binding.handedOverTo)) {
      const activeIds = activeCoordinators.map((c) => c.sessionId).join(', ');
      throw new PierError(
        'coordinator_handed_over',
        `当前会话（${candidateId}）已不再是该事项主控，主控权已交接给：${activeIds}。请立即停止派发，避免与新主控冲突。`,
        409,
      );
    }
  }
}

async function sendNotificationFailOpen(
  host: PierPluginServerHost,
  sessionId: string,
  role: 'from' | 'to',
  text: string,
): Promise<HandoverNotificationStatus> {
  const requestId = randomUUID();
  try {
    await host.sendSystemMessage(sessionId, text, requestId);
    return { sessionId, role, status: 'sent', requestId };
  } catch (error) {
    const errorCode = error instanceof PierError ? error.code : 'send_failed';
    const errorMessage = error instanceof Error ? error.message : String(error);
    host.log('warn', 'pier.matters.handover_notify_failed', {
      sessionId,
      role,
      requestId,
      code: errorCode,
    });
    return {
      sessionId,
      role,
      status: 'failed',
      requestId,
      errorCode,
      errorMessage,
    };
  }
}

export async function executeCoordinatorHandover(
  deps: CoordinatorHandoverDeps,
  matterId: string,
  input: HandoverCoordinatorInput,
): Promise<HandoverCoordinatorResult> {
  const { store, host, wake } = deps;
  const matter = await store.requireMatter(matterId);
  const storeResult = await store.handoverCoordinator(matterId, {
    toSessionId: input.toSessionId,
    ...(input.fromSessionId !== undefined && { fromSessionId: input.fromSessionId }),
  });

  if (!storeResult.alreadySoleCoordinator) {
    host.emitPluginEvent({
      type: 'matter.coordinator_handed_over',
      resourceId: matterId,
      sessionId: storeResult.toSessionId,
      ...(matter.ownerId && { ownerId: matter.ownerId }),
      payload: {
        matterId,
        toSessionId: storeResult.toSessionId,
        demotedCoordinatorIds: storeResult.demotedCoordinatorIds,
        transferredDelegationIds: storeResult.transferredDelegations.map((d) => d.id),
        transferredCount: storeResult.transferredDelegations.length,
        ...(input.requestId && { requestId: input.requestId }),
      },
    });
    host.notifyWorkspaceChange();
  }

  const notifications: HandoverNotificationStatus[] = [];
  const shouldNotify = input.notify !== false && !storeResult.alreadySoleCoordinator;
  if (shouldNotify) {
    let sessionsById = new Map<string, Session>();
    try {
      const listed = await host.listSessions();
      sessionsById = new Map(listed.sessions.map((s) => [s.id, s]));
    } catch (error) {
      host.log('warn', 'pier.matters.handover_catalog_unavailable', {
        matterId,
        code: error instanceof PierError ? error.code : 'catalog_failed',
      });
    }

    const toTitle = sessionsById.get(storeResult.toSessionId)?.title;
    for (const oldId of storeResult.demotedCoordinatorIds) {
      const noticeText = formatHandoverOldCoordinatorNotice({
        matterId,
        matterTitle: matter.title,
        toSessionId: storeResult.toSessionId,
        toSessionTitle: toTitle,
        transferredCount: storeResult.transferredDelegations.length,
        askBrief: input.askBrief,
        note: input.note,
      });
      notifications.push(await sendNotificationFailOpen(host, oldId, 'from', noticeText));
    }

    let memoryKeys: string[] = [];
    try {
      memoryKeys = memoryPointers(await store.effectiveMemory(matterId)).memoryKeys;
    } catch {
      memoryKeys = [];
    }

    const demotedSet = new Set(storeResult.demotedCoordinatorIds);
    const bindings = await store.listBindings(matterId);
    const recentCompletedMembers = bindings
      .filter(
        (b) =>
          b.sessionId !== storeResult.toSessionId &&
          !demotedSet.has(b.sessionId) &&
          b.workState === 'done',
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, handoverLimits.maxRecentCompletedMembers)
      .map((b) => ({
        sessionId: b.sessionId,
        title: sessionsById.get(b.sessionId)?.title || b.sessionId,
        summary: b.summary,
        lastDigest: b.lastDigest,
        workState: b.workState,
      }));

    const childTitles = new Map<string, string>();
    for (const d of storeResult.transferredDelegations) {
      const title = sessionsById.get(d.childSessionId)?.title;
      if (title) childTitles.set(d.childSessionId, title);
    }

    const cardText = formatHandoverCard({
      matterId,
      matterTitle: matter.title,
      matterSummary: matter.summary,
      toSessionId: storeResult.toSessionId,
      demotedCoordinatorIds: storeResult.demotedCoordinatorIds,
      memoryKeys,
      transferredDelegations: storeResult.transferredDelegations,
      childTitles,
      recentCompletedMembers,
      note: input.note,
    });
    notifications.push(
      await sendNotificationFailOpen(host, storeResult.toSessionId, 'to', cardText),
    );
  }

  // Immediately wake the new coordinator for any transferred reviewing or
  // pending-callback delegations so in-flight callbacks never stall or drop.
  const hasPendingForNewCoordinator =
    storeResult.transferredDelegations.some((d) => d.status === 'reviewing' || d.pendingCallback) ||
    (
      await store.listDelegations({
        supervisorSessionId: storeResult.toSessionId,
        onlyPendingCallbacks: true,
      })
    ).length > 0;
  if (hasPendingForNewCoordinator) {
    wake?.scheduleFlush(storeResult.toSessionId);
  }

  return {
    matterId: storeResult.matterId,
    toSessionId: storeResult.toSessionId,
    demotedCoordinatorIds: storeResult.demotedCoordinatorIds,
    transferredDelegations: storeResult.transferredDelegations,
    alreadySoleCoordinator: storeResult.alreadySoleCoordinator,
    notifications,
  };
}
