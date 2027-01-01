import { PierError, type Detail } from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import type { CaptainInstance } from './model.ts';
import type { CaptainQuietWindowBlockDetails } from './schemas-self-handover.ts';
import type { CaptainStore } from './store/contract.ts';

export interface CaptainQuietWindowAssessment {
  blocked: boolean;
  blockedReasons: string[];
  dispatchingRouteIds: string[];
  openWorkCount: number;
  activityState?: string;
  pendingApprovals: number;
  pendingQuestions: number;
  accessDenied?: boolean;
}

async function readCaptainSessionDetailForQuietWindow(params: {
  host: PierPluginServerHost;
  sessionId: string;
  subject?: PluginSubject;
}): Promise<Detail> {
  const { host, sessionId, subject } = params;
  if (subject) {
    return host.requestAs<Detail>(subject, {
      origin: 'automation',
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}?turns=4`,
    });
  }
  if (typeof host.readSession === 'function') {
    return host.readSession(sessionId, 4);
  }
  throw new PierError('session_status_unavailable', '无法读取当前船长会话状态。', 503);
}

/**
 * Shared Captain quiet-window evaluator used uniformly by REST (`user_rest`),
 * self-initiated MCP (`self_mcp`), and the generic `SessionSuccessionAdapter`
 * (`listCandidates` & `execute`).
 */
export async function evaluateCaptainQuietWindow(params: {
  host: PierPluginServerHost;
  store: CaptainStore;
  captain: CaptainInstance;
  subject?: PluginSubject;
  selfInitiated: boolean;
  escapeRecovery?: boolean;
}): Promise<CaptainQuietWindowAssessment> {
  const { host, store, captain, subject, selfInitiated, escapeRecovery } = params;
  const blockedReasons: string[] = [];
  let activityState: string | undefined;
  let pendingApprovals = 0;
  let pendingQuestions = 0;
  let runningTurnCount = 0;
  let isRunning = false;
  let runningExempted = false;
  let accessDenied = false;

  const dispatchingRoutes = await store.listRoutes({
    captainId: captain.id,
    states: ['dispatching'],
    limit: 20,
  });
  const dispatchingRouteIds = dispatchingRoutes.map((r) => r.id);
  if (dispatchingRouteIds.length > 0) {
    blockedReasons.push('routes_dispatching');
  }

  if (captain.sessionId) {
    try {
      const detail = await readCaptainSessionDetailForQuietWindow({
        host,
        sessionId: captain.sessionId,
        subject,
      });
      activityState = detail.session.activity?.state;
      pendingApprovals = detail.approvals?.length ?? 0;
      pendingQuestions = detail.pendingQuestions?.length ?? 0;
      const turns = detail.turns ?? [];
      runningTurnCount = turns.filter((t) => t.status === 'running').length;
      const latestTurnStatus = turns.length > 0 ? turns[turns.length - 1]?.status : undefined;
      isRunning = activityState === 'running' || runningTurnCount > 0;

      if (pendingApprovals > 0 || activityState === 'waiting-approval') {
        blockedReasons.push('waiting_approval');
      }
      if (pendingQuestions > 0 || activityState === 'waiting-input') {
        blockedReasons.push('waiting_input');
      }
      if (!selfInitiated && isRunning) {
        // P1-R4: Never exempt a healthy running Captain turn solely because another
        // session exhausted the shared channel; only this Captain session/turn's own
        // explicit failure fact may exempt `running` during escape recovery.
        const hasExplicitFailure = activityState === 'failed' || latestTurnStatus === 'failed';
        runningExempted = Boolean(escapeRecovery) && hasExplicitFailure;
        if (!runningExempted) {
          blockedReasons.push('session_running');
        }
      }
    } catch (error) {
      if (
        error instanceof PierError &&
        (error.status === 404 || error.code === 'session_not_found' || error.code === 'not_found')
      ) {
        // Missing/archived session is treated as a fault-recovery state and allowed.
      } else if (error instanceof PierError && error.status === 403) {
        accessDenied = true;
        blockedReasons.push('session_access_denied');
      } else {
        blockedReasons.push('session_status_unavailable');
      }
    }
  }

  const approvalWork = Math.max(pendingApprovals, activityState === 'waiting-approval' ? 1 : 0);
  const questionWork = Math.max(pendingQuestions, activityState === 'waiting-input' ? 1 : 0);
  const runningWork =
    isRunning && !selfInitiated && !runningExempted ? Math.max(runningTurnCount, 1) : 0;
  const openWorkCount = dispatchingRouteIds.length + approvalWork + questionWork + runningWork;

  return {
    blocked: blockedReasons.length > 0,
    blockedReasons,
    dispatchingRouteIds,
    openWorkCount,
    ...(activityState !== undefined && { activityState }),
    pendingApprovals,
    pendingQuestions,
    ...(accessDenied && { accessDenied: true }),
  };
}

export async function assertCaptainQuietWindow(params: {
  host: PierPluginServerHost;
  store: CaptainStore;
  captain: CaptainInstance;
  subject?: PluginSubject;
  selfInitiated: boolean;
  escapeRecovery?: boolean;
}): Promise<void> {
  const assessment = await evaluateCaptainQuietWindow(params);
  if (assessment.accessDenied) {
    throw new PierError('session_access_denied', '无权读取当前船长会话状态。', 403);
  }
  if (!assessment.blocked) return;

  const details: CaptainQuietWindowBlockDetails = {
    captainId: params.captain.id,
    sessionId: params.captain.sessionId ?? null,
    ...(assessment.activityState !== undefined && { activityState: assessment.activityState }),
    ...(assessment.pendingApprovals > 0 && { pendingApprovals: assessment.pendingApprovals }),
    ...(assessment.pendingQuestions > 0 && { pendingQuestions: assessment.pendingQuestions }),
    dispatchingRouteIds: assessment.dispatchingRouteIds,
    blockedReasons: assessment.blockedReasons,
    selfInitiated: params.selfInitiated,
    suggestion: '请等待当前轮次与在途路由完成后重试，或显式传入 force: true 强制换代。',
  };
  throw new PierError(
    'captain_quiet_window_blocked',
    `当前船长未处于安静窗口（原因：${assessment.blockedReasons.join(', ')}），已拒绝换代；请稍后重试或显式传入 force: true。`,
    409,
    undefined,
    details,
  );
}
