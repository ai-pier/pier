import { randomUUID } from 'node:crypto';
import { PierError, type Detail, type Receipt } from '@ai-pier/core';
import {
  HANDOVER_DISTILL_DEFAULT_TIMEOUT_MS,
  HANDOVER_DISTILL_MARKER_TTL_MS,
  buildPreDistillPrompt,
  classifyCoordinatorQuietWindow,
  computeOwnMemoryWatermark,
  deterministicHandoverUuid,
  isAsyncPreDistillOnly,
  type HandoverBlockingDelegation,
  type HandoverPendingDistillMarker,
  type HandoverPreDistillMode,
  type HandoverPreDistillReport,
  type HandoverQuietWindowReport,
  type HandoverSessionQuietCheck,
  type MattersContextView,
} from './schemas-ops-handover.ts';
import type { HandoverLeadInput, HandoverOpsCtx, HandoverOpsDeps } from './service-ops-handover.ts';

const DISTILL_MARKER_KEY_PREFIX = 'ops.handover_distill.';

function distillMarkerKey(matterId: string): string {
  return `${DISTILL_MARKER_KEY_PREFIX}${matterId}`;
}

async function readPendingDistillMarker(
  ctx: HandoverOpsCtx,
  matterId: string,
): Promise<HandoverPendingDistillMarker | undefined> {
  const key = distillMarkerKey(matterId);
  const policies = await ctx.service.store.listPolicies(ctx.caller.captain.id);
  const entry = policies.find((p) => p.key === key);
  if (!entry) return undefined;
  try {
    const parsed = JSON.parse(entry.value) as Partial<HandoverPendingDistillMarker>;
    if (!parsed.requestedAt || !Array.isArray(parsed.sessionIds)) return undefined;
    const ageMs = Date.now() - Date.parse(parsed.requestedAt);
    if (!Number.isFinite(ageMs) || ageMs > HANDOVER_DISTILL_MARKER_TTL_MS) return undefined;
    return {
      matterId,
      sessionIds: parsed.sessionIds.filter((s): s is string => typeof s === 'string'),
      requestIds: parsed.requestIds ?? {},
      turnIds: parsed.turnIds ?? {},
      baselineMemorySignature:
        typeof parsed.baselineMemorySignature === 'string'
          ? parsed.baselineMemorySignature
          : 'empty',
      requestedAt: parsed.requestedAt,
    };
  } catch {
    return undefined;
  }
}

async function writePendingDistillMarker(
  ctx: HandoverOpsCtx,
  marker: HandoverPendingDistillMarker,
): Promise<void> {
  await ctx.service.store.upsertPolicy(
    ctx.caller.captain.id,
    distillMarkerKey(marker.matterId),
    JSON.stringify(marker),
  );
}

export async function clearPendingDistillMarker(
  ctx: HandoverOpsCtx,
  matterId: string,
): Promise<void> {
  await ctx.service.store.deletePolicy(ctx.caller.captain.id, distillMarkerKey(matterId));
}

function resolveOriginalCoordinatorIds(
  ctx: HandoverOpsCtx,
  matterId: string,
  matterCtx: MattersContextView | undefined,
  fromSessionId?: string,
  toSessionId?: string,
): string[] {
  if (fromSessionId) return [fromSessionId];
  const ids = new Set<string>();
  for (const member of matterCtx?.members ?? []) {
    if (
      member.matterId === matterId &&
      member.role === 'coordinator' &&
      member.workState !== 'archived' &&
      member.sessionId !== toSessionId
    ) {
      ids.add(member.sessionId);
    }
  }
  if (ids.size === 0) {
    for (const [sid, info] of ctx.acl.topology) {
      if (
        info.groupId === matterId &&
        info.role === 'lead' &&
        !info.isManagedChild &&
        sid !== toSessionId
      ) {
        ids.add(sid);
      }
    }
  }
  return [...ids];
}

async function inspectCoordinatorQuietCheck(
  ctx: HandoverOpsCtx,
  deps: HandoverOpsDeps,
  sessionId: string,
  pendingDistillTurnId: string | undefined,
  memoryAdvancedSinceDistill: boolean,
): Promise<HandoverSessionQuietCheck> {
  try {
    await deps.assertHttpSession(ctx, 'read', sessionId);
    const detail = await deps.readSessionDetail(ctx, sessionId, 4);
    return classifyCoordinatorQuietWindow(detail, pendingDistillTurnId, memoryAdvancedSinceDistill);
  } catch (error) {
    if (error instanceof PierError && error.status === 403) throw error;
    if (
      error instanceof PierError &&
      (error.status === 404 ||
        error.status >= 502 ||
        error.code === 'session_not_found' ||
        error.code === 'device_offline' ||
        error.code === 'source_unavailable')
    ) {
      return {
        sessionId,
        classification: 'failed_recovery',
        activityState: 'unknown',
        activeTool: null,
        runningTurnCount: 0,
        queuedCount: 0,
        reasons: [error.code || 'session_unreachable'],
      };
    }
    throw error;
  }
}

export async function evaluateQuietWindow(
  ctx: HandoverOpsCtx,
  deps: HandoverOpsDeps,
  input: HandoverLeadInput,
  matterCtx: MattersContextView | undefined,
): Promise<{
  report: HandoverQuietWindowReport;
  memoryWatermark: { signature: string; latestUpdatedAt: string | null };
}> {
  const coordinatorIds = resolveOriginalCoordinatorIds(
    ctx,
    input.matterId,
    matterCtx,
    input.fromSessionId,
    input.toSessionId,
  );
  const memoryWatermark = computeOwnMemoryWatermark(matterCtx?.memory?.own);
  const pendingMarker = await readPendingDistillMarker(ctx, input.matterId);
  const memoryAdvancedSinceDistill =
    pendingMarker !== undefined &&
    memoryWatermark.signature !== pendingMarker.baselineMemorySignature;

  const sessions: HandoverSessionQuietCheck[] = [];
  for (const sid of coordinatorIds) {
    sessions.push(
      await inspectCoordinatorQuietCheck(
        ctx,
        deps,
        sid,
        pendingMarker?.turnIds[sid],
        memoryAdvancedSinceDistill,
      ),
    );
  }

  const classBySession = new Map(sessions.map((s) => [s.sessionId, s.classification]));
  const coordinatorIdSet = new Set(coordinatorIds);
  const blockingDelegations: HandoverBlockingDelegation[] = [];
  for (const del of matterCtx?.delegations ?? []) {
    if (del.matterId !== input.matterId) continue;
    if (del.status !== 'reviewing' && del.pendingCallback !== true) continue;
    if (coordinatorIdSet.size > 0 && !coordinatorIdSet.has(del.supervisorSessionId)) continue;
    if (classBySession.get(del.supervisorSessionId) === 'failed_recovery') continue;
    blockingDelegations.push({
      delegationId: del.id,
      childSessionId: del.childSessionId,
      supervisorSessionId: del.supervisorSessionId,
      status: del.status,
      pendingCallback: Boolean(del.pendingCallback),
    });
  }

  const blockedSessions = sessions.filter((s) => s.classification === 'blocked');
  const skippedChecks: string[] = [
    ...blockedSessions.map((s) => `session:${s.sessionId}:${s.reasons.join('+')}`),
    ...blockingDelegations.map(
      (d) =>
        `delegation:${d.delegationId}:${d.status}${d.pendingCallback ? '+pendingCallback' : ''}`,
    ),
  ];

  if (skippedChecks.length > 0 && !input.force) {
    const parts: string[] = [];
    if (blockedSessions.length > 0) {
      parts.push(
        `活跃原主控会话：${blockedSessions
          .map((s) => `${s.sessionId}（state=${s.activityState}，原因=${s.reasons.join(', ')}）`)
          .join('；')}`,
      );
    }
    if (blockingDelegations.length > 0) {
      parts.push(
        `活跃托管回调/验收：${blockingDelegations
          .map(
            (d) =>
              `${d.delegationId}（status=${d.status}${d.pendingCallback ? ', pendingCallback=true' : ''}）`,
          )
          .join('；')}`,
      );
    }
    throw new PierError(
      'handover_quiet_window_blocked',
      `原主控尚未进入安静窗口，已拒绝硬切：${parts.join('；')}。建议等待原主控回到 idle，或先触发前置蒸馏（preDistill="auto"/"request"）；如确需紧急强切请显式传入 force=true。`,
      409,
      undefined,
      {
        matterId: input.matterId,
        status: 'blocked',
        blockedSessions,
        blockingDelegations,
        recommendations: [
          'wait_for_quiet_window',
          'pre_distill_then_handover',
          'force_emergency_handover',
        ],
      },
    );
  }

  const forced = skippedChecks.length > 0 && Boolean(input.force);
  const hasFailedRecovery = sessions.some((s) => s.classification === 'failed_recovery');
  const status: HandoverQuietWindowReport['status'] = forced
    ? 'forced'
    : hasFailedRecovery
      ? 'failed_recovery'
      : 'quiet';

  return {
    memoryWatermark,
    report: {
      status,
      forced,
      checkedSessionIds: coordinatorIds,
      sessions,
      ...(skippedChecks.length > 0 && { skippedChecks }),
      ...(blockingDelegations.length > 0 && { blockingDelegations }),
    },
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDistillTurnDone(
  detail: Detail,
  sentTurnId?: string,
): { done: boolean; failed: boolean } {
  const activity = detail.session.activity;
  const turns = detail.turns ?? [];
  const matched = sentTurnId ? turns.find((t) => t.id === sentTurnId) : turns.at(-1);
  if (activity.state === 'failed' || matched?.status === 'failed') {
    return { done: false, failed: true };
  }
  const hasRunning =
    activity.state === 'running' ||
    activity.state === 'waiting-approval' ||
    activity.state === 'waiting-input' ||
    Boolean(activity.activeTool) ||
    turns.some((t) => t.status === 'running') ||
    (activity.queuedCount ?? 0) > 0 ||
    (detail.queuedMessages?.length ?? 0) > 0;
  if (hasRunning) return { done: false, failed: false };
  if (sentTurnId && matched && matched.status !== 'completed') {
    return { done: false, failed: false };
  }
  return { done: activity.state === 'idle', failed: false };
}

export async function runPreHandoverDistillation(params: {
  ctx: HandoverOpsCtx;
  deps: HandoverOpsDeps;
  input: HandoverLeadInput;
  matterTitle: string;
  matterCtx: MattersContextView | undefined;
  quietWindow: HandoverQuietWindowReport;
  memoryWatermark: { signature: string; latestUpdatedAt: string | null };
}): Promise<{ report: HandoverPreDistillReport; asyncRequested?: Record<string, unknown> }> {
  const { ctx, deps, input, matterTitle, matterCtx, quietWindow, memoryWatermark } = params;
  const mode: HandoverPreDistillMode = input.preDistill ?? 'skip';
  if (mode === 'skip') {
    return { report: { mode: 'skip', status: 'skipped', sessionIds: [] } };
  }
  if (quietWindow.checkedSessionIds.length === 0) {
    return { report: { mode, status: 'skipped_no_coordinator', sessionIds: [] } };
  }

  const healthySessions = quietWindow.sessions.filter((s) => s.classification === 'quiet');
  if (healthySessions.length === 0) {
    const allUnhealthy = quietWindow.sessions.every((s) => s.classification === 'failed_recovery');
    return {
      report: {
        mode,
        status: allUnhealthy ? 'skipped_unhealthy' : 'skipped_forced_busy',
        sessionIds: quietWindow.checkedSessionIds,
        reason: quietWindow.sessions.map((s) => `${s.sessionId}:${s.reasons.join('+')}`).join('; '),
      },
    };
  }

  const targetIds = healthySessions.map((s) => s.sessionId);
  const prompt = buildPreDistillPrompt({
    matterId: input.matterId,
    matterTitle,
    summary: input.summary ?? input.note,
  });
  const requestIds: Record<string, string> = {};
  const turnIds: Record<string, string> = {};
  const startedAt = Date.now();

  for (const sid of targetIds) {
    const reqId = input.requestId
      ? deterministicHandoverUuid(
          `captain-handover-predistill:${input.requestId}:${input.matterId}:${sid}`,
        )
      : randomUUID();
    requestIds[sid] = reqId;
    try {
      await deps.assertHttpSession(ctx, 'reply', sid);
      const receipt = await deps.requestAuto<Receipt>(
        ctx,
        'POST',
        `/api/sessions/${encodeURIComponent(sid)}/messages`,
        {
          text: prompt,
          requestId: reqId,
          replyMode: 'none',
          ...(ctx.caller.captain.sessionId && { fromSessionId: ctx.caller.captain.sessionId }),
        },
      );
      if (receipt.turnId) turnIds[sid] = receipt.turnId;
    } catch (error) {
      const errCode = error instanceof PierError ? error.code : 'distill_send_failed';
      if (!input.force) {
        throw new PierError(
          'pre_distill_incomplete',
          `向前主控 ${sid} 发送前置蒸馏指令失败（${errCode}），已拒绝直接切班以防丢失上下文。如确需紧急强切请显式传入 force=true。`,
          409,
          undefined,
          { matterId: input.matterId, sessionId: sid, reason: 'send_failed', errorCode: errCode },
        );
      }
      return {
        report: {
          mode,
          status: 'timed_out_forced',
          sessionIds: targetIds,
          requestIds,
          memoryUpdated: false,
          baselineMemoryUpdatedAt: memoryWatermark.latestUpdatedAt,
          elapsedMs: Date.now() - startedAt,
          reason: `send_failed:${errCode}`,
        },
      };
    }
  }

  await writePendingDistillMarker(ctx, {
    matterId: input.matterId,
    sessionIds: targetIds,
    requestIds,
    turnIds,
    baselineMemorySignature: memoryWatermark.signature,
    requestedAt: new Date().toISOString(),
  });

  if (isAsyncPreDistillOnly({ preDistill: mode, waitForDistill: input.waitForDistill })) {
    const auditEntryId = await deps.recordOpsAudit(
      ctx,
      input.matterId,
      matterTitle,
      `已触发主控换班前置蒸馏：${matterTitle}`,
      `已向原主控 ${targetIds.join(', ')} 发送前置蒸馏指令，等待写完共享记忆后再执行二次切班。`,
      targetIds[0],
    );
    const report: HandoverPreDistillReport = {
      mode,
      status: 'requested',
      sessionIds: targetIds,
      requestIds,
      baselineMemoryUpdatedAt: memoryWatermark.latestUpdatedAt,
    };
    return {
      report,
      asyncRequested: {
        ok: true,
        action: 'handover_lead',
        status: 'distill_requested',
        matterId: input.matterId,
        distillSessionIds: targetIds,
        distillRequestIds: requestIds,
        quietWindow,
        preDistill: report,
        auditEntryId,
      },
    };
  }

  const timeoutMs = input.distillTimeoutMs ?? HANDOVER_DISTILL_DEFAULT_TIMEOUT_MS;
  const deadline = startedAt + timeoutMs;
  const pollIntervalMs = timeoutMs <= 2_000 ? 50 : 250;
  const requireMemoryUpdate = matterCtx?.memory !== undefined;
  let memoryUpdated = !requireMemoryUpdate;
  let currentMemoryUpdatedAt = memoryWatermark.latestUpdatedAt;
  let failureReason: string | undefined;

  while (true) {
    let allIdle = true;
    for (const sid of targetIds) {
      const detail = await deps.readSessionDetail(ctx, sid, 4);
      const turnState = isDistillTurnDone(detail, turnIds[sid]);
      if (turnState.failed) {
        failureReason = `distill_turn_failed:${sid}`;
        allIdle = false;
        break;
      }
      if (!turnState.done) allIdle = false;
    }
    if (failureReason) break;

    if (requireMemoryUpdate) {
      const latestCtx = await deps.requestAuto<MattersContextView>(
        ctx,
        'GET',
        `/api/matters/${encodeURIComponent(input.matterId)}`,
      );
      const currentWatermark = computeOwnMemoryWatermark(latestCtx.memory?.own);
      currentMemoryUpdatedAt = currentWatermark.latestUpdatedAt;
      memoryUpdated = currentWatermark.signature !== memoryWatermark.signature;
    }

    if (allIdle && memoryUpdated) {
      await clearPendingDistillMarker(ctx, input.matterId);
      return {
        report: {
          mode,
          status: 'completed',
          sessionIds: targetIds,
          requestIds,
          memoryUpdated,
          baselineMemoryUpdatedAt: memoryWatermark.latestUpdatedAt,
          currentMemoryUpdatedAt,
          elapsedMs: Date.now() - startedAt,
        },
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      failureReason = allIdle
        ? 'memory_not_updated_before_timeout'
        : 'session_not_idle_before_timeout';
      break;
    }
    await sleepMs(Math.min(pollIntervalMs, remaining));
  }

  if (!input.force) {
    throw new PierError(
      'pre_distill_incomplete',
      `前置蒸馏在 ${timeoutMs}ms 内未完成落盘（${failureReason ?? 'timeout'}），已拒绝直接切班以防丢失上下文。请等待原主控写入共享记忆后重试，或显式传入 force=true 紧急强切。`,
      409,
      undefined,
      {
        matterId: input.matterId,
        sessionIds: targetIds,
        requestIds,
        timeoutMs,
        memoryUpdated,
        reason: failureReason ?? 'timeout',
      },
    );
  }

  return {
    report: {
      mode,
      status: 'timed_out_forced',
      sessionIds: targetIds,
      requestIds,
      memoryUpdated,
      baselineMemoryUpdatedAt: memoryWatermark.latestUpdatedAt,
      currentMemoryUpdatedAt,
      elapsedMs: Date.now() - startedAt,
      reason: failureReason ?? 'timeout',
    },
  };
}
