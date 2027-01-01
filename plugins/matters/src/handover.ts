import { callbackAttempt } from './callback-attempt.ts';
import { callback } from './callback-state.ts';
import { findCommittedCallbackMessage, UNCONFIRMED_HISTORY_TURNS } from './callback-reconcile.ts';
import { randomUUID } from 'node:crypto';
import { PierError, type Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import { memoryPointers } from './events.ts';
import type { DeliveryReceipt } from './delivery-receipt.ts';
import { matchesGlobalMemoryAudience, type GlobalMemoryEntry } from './global-memory-model.ts';
import type { EffectiveMatterMemory, MatterMemoryEntry, MatterSessionBinding } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';
import { getInFlightSessionGroupSync, sessionGroupSyncKey } from './session-groups-bridge.ts';
import {
  formatHandoverCardWithMeta,
  formatHandoverOldCoordinatorNotice,
  handoverLimits,
  type HandoverCoordinatorInput,
  type HandoverCoordinatorResult,
  type HandoverMemorySummary,
  type HandoverNotificationStatus,
} from './handover-types.ts';

const HIGH_PRIORITY_MEMORY_KEYS = new Map<string, number>([
  ['preferences', 0],
  ['decisions', 1],
  ['status', 2],
  ['progress', 3],
  ['context', 4],
  ['architecture', 5],
]);

function selectHandoverMemorySummaries(memory: EffectiveMatterMemory): HandoverMemorySummary[] {
  const rank = (entry: MatterMemoryEntry) => HIGH_PRIORITY_MEMORY_KEYS.get(entry.key) ?? 99;
  const ownSorted = [...memory.own].sort(
    (a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt),
  );
  const seen = new Set<string>();
  const summaries: HandoverMemorySummary[] = [];
  for (const entry of ownSorted) {
    if (summaries.length >= handoverLimits.maxMemorySummariesInCard) break;
    seen.add(entry.key);
    summaries.push({
      key: entry.key,
      title: entry.title,
      preview: entry.content,
      inherited: false,
    });
  }
  for (const group of [...memory.ancestors].reverse()) {
    const sorted = [...group.entries].sort(
      (a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt),
    );
    for (const entry of sorted) {
      if (summaries.length >= handoverLimits.maxMemorySummariesInCard) break;
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
      summaries.push({
        key: entry.key,
        title: entry.title,
        preview: entry.content,
        inherited: true,
      });
    }
  }
  return summaries;
}

export interface HandoverWake {
  scheduleFlush(supervisorSessionId: string, delayMs?: number): void;
  cancelSupervisorTimers?(supervisorSessionId: string): void;
}

export interface CoordinatorHandoverDeps {
  store: MattersStoreLike;
  host: PierPluginServerHost;
  wake?: HandoverWake;
  loadEffectiveMemory?: (matterId: string) => Promise<EffectiveMatterMemory>;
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
    await host.sendSystemMessage(
      sessionId,
      text,
      requestId,
      role === 'from' ? { skipTargetRedirect: true } : undefined,
    );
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

// A supervisor may have received the callback while its HTTP acknowledgement is still in flight.
// Read once per outgoing supervisor and compare the same attempt again inside the store transaction.
async function acceptedCallbacks(
  { store, host }: CoordinatorHandoverDeps,
  matterId: string,
  input: HandoverCoordinatorInput,
) {
  const supervisors = input.fromSessionId
    ? [input.fromSessionId]
    : (await store.listBindings(matterId))
        .filter((b) => b.role === 'coordinator' && b.sessionId !== input.toSessionId)
        .map((b) => b.sessionId);
  const accepted = new Set<string>();
  for (const supervisorSessionId of supervisors) {
    const pending = await store.listDelegations({ supervisorSessionId, onlyCallbacks: true });
    const attempts = pending.flatMap((d) => {
      const delivery = callback(d).delivery;
      return delivery?.phase === 'sending' ||
        delivery?.phase === 'unconfirmed' ||
        (delivery?.phase === 'delivered' && !delivery.nativeAccepted)
        ? [delivery.requestId]
        : [];
    });
    if (!attempts.length) continue;
    const pendingById = new Map(attempts.map((id) => [id, callbackAttempt(store, id)]));
    const detail = await host.readSession(supervisorSessionId, UNCONFIRMED_HISTORY_TURNS);
    for (const [id, pending] of pendingById) {
      if (detail && findCommittedCallbackMessage(detail, id)) accepted.add(id);
      else if (pending && (await pending)) accepted.add(id);
    }
  }
  return accepted;
}

export async function executeCoordinatorHandover(
  deps: CoordinatorHandoverDeps,
  matterId: string,
  input: HandoverCoordinatorInput,
): Promise<HandoverCoordinatorResult> {
  const { store, host, wake } = deps;
  const matter = await store.requireMatter(matterId);
  const storeResult = await store.handoverCoordinator(matterId, {
    acceptedCallbackRequests: await acceptedCallbacks(deps, matterId, input),
    toSessionId: input.toSessionId,
    ...(input.fromSessionId !== undefined && { fromSessionId: input.fromSessionId }),
  });

  if (!storeResult.alreadySoleCoordinator) {
    const replaced: string[] = [];
    for (const oldId of storeResult.demotedCoordinatorIds) {
      if (
        (await store.sessionBindings(oldId)).some(
          (b) => b.role === 'coordinator' && b.workState === 'active',
        )
      )
        continue;
      replaced.push(oldId);
      wake?.cancelSupervisorTimers?.(oldId);
    }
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
        reboundDirectoryIds: storeResult.reboundDirectoryIds,
        reboundDirectoryCount: storeResult.reboundDirectoryIds.length,
        ...(input.requestId && { requestId: input.requestId }),
      },
    });
    for (const oldId of replaced) {
      host.emitPluginEvent({
        type: 'session.succeeded',
        resourceId: matterId,
        sessionId: storeResult.toSessionId,
        ...(matter.ownerId && { ownerId: matter.ownerId }),
        payload: {
          fromSessionId: oldId,
          toSessionId: storeResult.toSessionId,
          groupId: matterId,
          transferredCount: storeResult.transferredDelegations.length,
          reboundDirectoryCount: storeResult.reboundDirectoryIds.length,
        },
      });
    }
    host.notifyWorkspaceChange();

    if (host.sessionGroups) {
      const demotedIds = storeResult.demotedCoordinatorIds.filter(
        (id) => id !== storeResult.toSessionId,
      );
      if (demotedIds.length > 0) {
        const inFlight = getInFlightSessionGroupSync(host);
        const keys = demotedIds.map((fromId) =>
          sessionGroupSyncKey(fromId, storeResult.toSessionId),
        );
        if (!keys.some((k) => inFlight.has(k))) {
          for (const k of keys) inFlight.add(k);
          try {
            let existingGroup = undefined;
            for (const fromId of demotedIds) {
              existingGroup = await host.sessionGroups.getBySessionId(fromId);
              if (existingGroup) break;
            }
            if (!existingGroup) {
              existingGroup = await host.sessionGroups.getBySessionId(storeResult.toSessionId);
            }
            const memberSessionIds = existingGroup
              ? [
                  ...existingGroup.memberSessionIds,
                  ...demotedIds.filter((id) => !existingGroup!.memberSessionIds.includes(id)),
                  storeResult.toSessionId,
                ]
              : [...demotedIds, storeResult.toSessionId];
            // A multi-coordinator consolidation has no unique outgoing active member.
            const initialActive = existingGroup
              ? existingGroup.activeSessionId
              : demotedIds.length === 1
                ? demotedIds[0]!
                : storeResult.toSessionId;
            await host.sessionGroups.createOrJoin({
              ...(existingGroup ? { groupId: existingGroup.groupId } : {}),
              title: matter.title,
              activeSessionId: initialActive,
              memberSessionIds,
              activateSessionId: storeResult.toSessionId,
              reason: 'matter_handover',
            });
          } catch (error) {
            host.log('warn', 'pier.matters.session_group_sync_failed', {
              matterId,
              toSessionId: storeResult.toSessionId,
              code: error instanceof PierError ? error.code : 'session_group_sync_failed',
            });
          } finally {
            for (const k of keys) inFlight.delete(k);
          }
        }
      }
    }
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

    if (input.notifyIncoming === false) {
      notifications.push({
        sessionId: storeResult.toSessionId,
        role: 'to',
        status: 'skipped',
      });
    } else {
      let memoryKeys: string[] = [];
      let memorySummaries: HandoverMemorySummary[] = [];
      let visibleGlobalEntries: GlobalMemoryEntry[] = [];
      let revBeforeMemoryRead = 0;
      let memoryLoaded = false;
      try {
        // Snapshot the global memory revision BEFORE loading effective memory and
        // constructing the handover card so mutations arriving during delivery are
        // never falsely marked as seen on the receiving coordinator.
        revBeforeMemoryRead = await store.getGlobalMemoryRevision();
        const effectiveMemory = deps.loadEffectiveMemory
          ? await deps.loadEffectiveMemory(matterId)
          : await store.effectiveMemory(matterId);
        memoryKeys = memoryPointers(effectiveMemory).memoryKeys;
        memorySummaries = selectHandoverMemorySummaries(effectiveMemory);
        visibleGlobalEntries = (effectiveMemory.global ?? [])
          .filter(
            (entry) =>
              entry.revision <= revBeforeMemoryRead &&
              matchesGlobalMemoryAudience(entry.audience, {
                role: 'coordinator',
                contextMode: 'collaborate',
              }),
          )
          .sort((a, b) => a.revision - b.revision || a.key.localeCompare(b.key));
        memoryLoaded = true;
      } catch (error) {
        host.log('warn', 'pier.matters.handover_memory_unavailable', {
          matterId,
          code: error instanceof PierError ? error.code : 'memory_failed',
        });
        memoryKeys = [];
        memorySummaries = [];
        visibleGlobalEntries = [];
        revBeforeMemoryRead = 0;
        memoryLoaded = false;
      }

      const demotedSet = new Set(storeResult.demotedCoordinatorIds);
      const bindings = await store.listBindings(matterId);
      const childReceipts = new Map<string, DeliveryReceipt>();
      for (const b of bindings) {
        if (b.receipt) childReceipts.set(b.sessionId, b.receipt);
      }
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
          ...(b.receipt && { receipt: b.receipt }),
        }));

      const childTitles = new Map<string, string>();
      const derivedWorktrees = new Set<string>(input.worktrees ?? []);
      const derivedArtifacts = new Set<string>(input.activeArtifacts ?? []);
      for (const d of storeResult.transferredDelegations) {
        const session = sessionsById.get(d.childSessionId);
        if (session?.title) childTitles.set(d.childSessionId, session.title);
        if (session?.cwd && derivedWorktrees.size < handoverLimits.maxWorktrees) {
          derivedWorktrees.add(session.cwd);
        }
        const receipt = d.receipt ?? childReceipts.get(d.childSessionId);
        if (receipt?.branch && derivedWorktrees.size < handoverLimits.maxWorktrees) {
          derivedWorktrees.add(`branch:${receipt.branch}`);
        }
        for (const art of receipt?.artifacts ?? []) {
          if (derivedArtifacts.size >= handoverLimits.maxActiveArtifacts) break;
          derivedArtifacts.add(art.note ? `${art.path} (${art.note})` : art.path);
        }
      }

      const renderedCard = formatHandoverCardWithMeta({
        matterId,
        matterTitle: matter.title,
        matterSummary: matter.summary,
        toSessionId: storeResult.toSessionId,
        demotedCoordinatorIds: storeResult.demotedCoordinatorIds,
        memoryKeys,
        ...(visibleGlobalEntries.length > 0 && {
          globalMemoryKeys: visibleGlobalEntries.map((entry) => entry.key),
        }),
        memorySummaries,
        transferredDelegations: storeResult.transferredDelegations,
        childTitles,
        childReceipts,
        recentCompletedMembers,
        openDecisions: input.openDecisions,
        activeArtifacts: [...derivedArtifacts],
        worktrees: [...derivedWorktrees],
        maxCardChars: input.maxCardChars,
        note: input.note,
      });
      // Only advance the receiver's global memory watermark up to the highest revision
      // completely covered by the rendered card. If global entries were truncated by
      // item or character limits, stop strictly before the first omitted revision.
      let snapshottedGlobalRev = 0;
      if (memoryLoaded && revBeforeMemoryRead > 0) {
        if (renderedCard.includedGlobalMemoryCount >= visibleGlobalEntries.length) {
          snapshottedGlobalRev = revBeforeMemoryRead;
        } else {
          const firstOmitted = visibleGlobalEntries[renderedCard.includedGlobalMemoryCount];
          snapshottedGlobalRev = firstOmitted ? Math.max(0, firstOmitted.revision - 1) : 0;
        }
      }
      const toReceipt = await sendNotificationFailOpen(
        host,
        storeResult.toSessionId,
        'to',
        renderedCard.text,
      );
      notifications.push(toReceipt);
      if (toReceipt.status === 'sent' && snapshottedGlobalRev > 0) {
        await store.markSessionGlobalMemorySeen(
          storeResult.toSessionId,
          snapshottedGlobalRev,
          toReceipt.requestId,
          snapshottedGlobalRev,
        );
      }
    }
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
    reboundDirectoryIds: storeResult.reboundDirectoryIds,
    alreadySoleCoordinator: storeResult.alreadySoleCoordinator,
    notifications,
  };
}
