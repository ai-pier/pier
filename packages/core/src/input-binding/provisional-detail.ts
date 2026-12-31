import type { Activity, Detail, Message, TurnSummary } from '../index.ts';

function isUserInputMessage(message: Message): boolean {
  return (
    message.role === 'user' && (!message.presentation || message.presentation.kind === 'attachment')
  );
}

function isTerminalTurnStatus(status: TurnSummary['status'] | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'interrupted';
}

/** Count standalone turns consisting solely of provisional user input messages. */
export function countProvisionalOnlyTurns(messages: readonly Message[]): number {
  const provisionalTurns = new Set<string>();
  const committedTurns = new Set<string>();
  for (const msg of messages) {
    if (!msg.turnId) continue;
    if (msg.provisional && isUserInputMessage(msg)) provisionalTurns.add(msg.turnId);
    else committedTurns.add(msg.turnId);
  }
  for (const id of committedTurns) provisionalTurns.delete(id);
  return provisionalTurns.size;
}

/**
 * Synchronize `detail.turns`, active turn pointers, and ghost provisional `activity`
 * after `messages` projection drops or reorders standalone provisional user turns.
 */
export function reconcileProjectedDetailMetadata(
  detail: Detail,
  rawMessages: readonly Message[],
  projectedMessages: Message[],
): Detail {
  if (projectedMessages === rawMessages) return detail;

  const rawProvisionalOnlyTurns = new Set<string>();
  const rawNonProvisionalTurns = new Set<string>();
  const rawProvisionalTurnTimes = new Map<string, Set<string>>();

  for (const msg of rawMessages) {
    if (!msg.turnId) continue;
    if (msg.provisional && isUserInputMessage(msg)) {
      rawProvisionalOnlyTurns.add(msg.turnId);
      if (msg.at) {
        let times = rawProvisionalTurnTimes.get(msg.turnId);
        if (!times) {
          times = new Set();
          rawProvisionalTurnTimes.set(msg.turnId, times);
        }
        times.add(msg.at);
      }
    } else {
      rawNonProvisionalTurns.add(msg.turnId);
    }
  }
  for (const id of rawNonProvisionalTurns) rawProvisionalOnlyTurns.delete(id);

  const survivingTurnIds = new Set<string>();
  const projectedTurnOrder: string[] = [];
  for (const msg of projectedMessages) {
    if (!msg.turnId || survivingTurnIds.has(msg.turnId)) continue;
    survivingTurnIds.add(msg.turnId);
    projectedTurnOrder.push(msg.turnId);
  }

  const droppedProvisionalTurnIds = new Set<string>();
  const droppedProvisionalTimestamps = new Set<string>();
  for (const turnId of rawProvisionalOnlyTurns) {
    if (!survivingTurnIds.has(turnId)) {
      droppedProvisionalTurnIds.add(turnId);
      for (const at of rawProvisionalTurnTimes.get(turnId) ?? []) {
        droppedProvisionalTimestamps.add(at);
      }
    }
  }

  let nextTurns = detail.turns;
  if (detail.turns) {
    const kept: TurnSummary[] = [];
    for (const turn of detail.turns) {
      if (droppedProvisionalTurnIds.has(turn.id)) {
        if (turn.startedAt) droppedProvisionalTimestamps.add(turn.startedAt);
        continue;
      }
      kept.push(turn);
    }

    // Align kept turns whose messages appear in `projectedMessages` with their projected order.
    const orderIndex = new Map<string, number>();
    for (let i = 0; i < projectedTurnOrder.length; i += 1) {
      orderIndex.set(projectedTurnOrder[i]!, i);
    }
    const orderedKept = [...kept].sort((a, b) => {
      const idxA = orderIndex.get(a.id);
      const idxB = orderIndex.get(b.id);
      if (idxA !== undefined && idxB !== undefined) return idxA - idxB;
      return 0;
    });
    const turnsChanged =
      orderedKept.length !== detail.turns.length ||
      orderedKept.some((turn, idx) => turn !== detail.turns![idx]);
    if (turnsChanged) nextTurns = orderedKept;
  }

  const fallbackRunningTurnId = nextTurns?.findLast((turn) => turn.status === 'running')?.id;
  const resolveTurnPointer = (current: string | undefined): string | undefined => {
    if (!current || !droppedProvisionalTurnIds.has(current)) return current;
    return fallbackRunningTurnId;
  };
  const nextSteerableTurnId = resolveTurnPointer(detail.steerableTurnId);
  const nextInterruptibleTurnId = resolveTurnPointer(detail.interruptibleTurnId);
  const nextQueueableTurnId = resolveTurnPointer(detail.queueableTurnId);

  let nextActivity: Activity = detail.session.activity;
  const hasRemainingProvisionalUser = projectedMessages.some(
    (msg) => msg.provisional && isUserInputMessage(msg),
  );
  const allRemainingTurnsTerminal =
    Boolean(nextTurns && nextTurns.length > 0) &&
    nextTurns!.every((turn) => isTerminalTurnStatus(turn.status));
  if (
    droppedProvisionalTurnIds.size > 0 &&
    !hasRemainingProvisionalUser &&
    allRemainingTurnsTerminal &&
    detail.session.activity.state === 'running' &&
    detail.session.activity.since !== undefined &&
    droppedProvisionalTimestamps.has(detail.session.activity.since)
  ) {
    nextActivity = {
      state: 'idle',
      ...(detail.session.activity.waiting?.length && {
        waiting: detail.session.activity.waiting,
      }),
    };
  }

  const nextDetail: Detail = {
    ...detail,
    messages: projectedMessages,
    ...(nextTurns !== undefined && { turns: nextTurns }),
    ...(nextActivity !== detail.session.activity && {
      session: { ...detail.session, activity: nextActivity },
    }),
  };

  if (nextSteerableTurnId !== detail.steerableTurnId) {
    if (nextSteerableTurnId) nextDetail.steerableTurnId = nextSteerableTurnId;
    else delete nextDetail.steerableTurnId;
  }
  if (nextInterruptibleTurnId !== detail.interruptibleTurnId) {
    if (nextInterruptibleTurnId) nextDetail.interruptibleTurnId = nextInterruptibleTurnId;
    else delete nextDetail.interruptibleTurnId;
  }
  if (nextQueueableTurnId !== detail.queueableTurnId) {
    if (nextQueueableTurnId) nextDetail.queueableTurnId = nextQueueableTurnId;
    else delete nextDetail.queueableTurnId;
  }

  return nextDetail;
}
