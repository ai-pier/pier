import type {
  BrokerBlockingDetails,
  BrokerBlockingRuntime,
  BrokerBlockingRuntimeReason,
  BrokerBlockingSession,
  BrokerBlockingSessionState,
} from '@ai-pier/core';

export const RUNTIME_RELOAD_REQUIRED_CODE = 'runtime_reload_required';
export const RUNTIME_BUSY_CODE = 'runtime_busy';

const VALID_SESSION_STATES = new Set<BrokerBlockingSessionState>([
  'running',
  'waiting-approval',
  'waiting-input',
  'in-flight',
]);

const VALID_RUNTIME_REASONS = new Set<BrokerBlockingRuntimeReason>([
  'active-session',
  'in-flight-operation',
  'list-failed',
  'list-timeout',
  'list-incomplete',
]);

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

function parseBlockingSession(item: unknown): BrokerBlockingSession | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const raw = item as Record<string, unknown>;
  if (typeof raw.agent !== 'string' || !raw.agent.trim()) return undefined;
  if (
    typeof raw.state !== 'string' ||
    !VALID_SESSION_STATES.has(raw.state as BrokerBlockingSessionState)
  ) {
    return undefined;
  }
  return {
    agent: raw.agent.trim(),
    state: raw.state as BrokerBlockingSessionState,
    ...(typeof raw.sessionId === 'string' && raw.sessionId.trim()
      ? { sessionId: raw.sessionId.trim() }
      : {}),
    ...(typeof raw.nativeId === 'string' && raw.nativeId.trim()
      ? { nativeId: raw.nativeId.trim() }
      : {}),
    ...(typeof raw.title === 'string' && raw.title.trim() ? { title: raw.title.trim() } : {}),
  };
}

function parseBlockingRuntime(item: unknown): BrokerBlockingRuntime | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const raw = item as Record<string, unknown>;
  if (typeof raw.agent !== 'string' || !raw.agent.trim()) return undefined;
  if (
    typeof raw.reason !== 'string' ||
    !VALID_RUNTIME_REASONS.has(raw.reason as BrokerBlockingRuntimeReason)
  ) {
    return undefined;
  }
  const activeSessions = nonNegativeInt(raw.activeSessions);
  const activeOperations = nonNegativeInt(raw.activeOperations);
  return {
    agent: raw.agent.trim(),
    reason: raw.reason as BrokerBlockingRuntimeReason,
    ...(activeSessions > 0 ? { activeSessions } : {}),
    ...(activeOperations > 0 ? { activeOperations } : {}),
  };
}

export function parseBrokerBlockingDetails(input: unknown): BrokerBlockingDetails | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const raw = input as Record<string, unknown>;
  const hasAnySignal =
    typeof raw.activeSessions === 'number' ||
    typeof raw.activeOperations === 'number' ||
    typeof raw.unknownRuntimes === 'number' ||
    Array.isArray(raw.blockingRuntimes) ||
    Array.isArray(raw.blockingSessions) ||
    typeof raw.pendingUpgrade === 'boolean' ||
    typeof raw.reloadRecommended === 'boolean';
  if (!hasAnySignal) return undefined;

  const blockingRuntimes = Array.isArray(raw.blockingRuntimes)
    ? raw.blockingRuntimes
        .map(parseBlockingRuntime)
        .filter((item): item is BrokerBlockingRuntime => item !== undefined)
    : [];
  const blockingSessions = Array.isArray(raw.blockingSessions)
    ? raw.blockingSessions
        .map(parseBlockingSession)
        .filter((item): item is BrokerBlockingSession => item !== undefined)
    : [];

  return {
    activeSessions: nonNegativeInt(raw.activeSessions),
    activeOperations: nonNegativeInt(raw.activeOperations),
    unsettledReceipts: nonNegativeInt(raw.unsettledReceipts),
    unackedDurableEvents: nonNegativeInt(raw.unackedDurableEvents),
    pendingApprovals: nonNegativeInt(raw.pendingApprovals),
    pendingQuestions: nonNegativeInt(raw.pendingQuestions),
    unknownRuntimes: nonNegativeInt(raw.unknownRuntimes),
    blockingRuntimes,
    blockingSessions,
    ...(typeof raw.pendingUpgrade === 'boolean' ? { pendingUpgrade: raw.pendingUpgrade } : {}),
    ...(typeof raw.reloadRecommended === 'boolean'
      ? { reloadRecommended: raw.reloadRecommended }
      : {}),
    ...(typeof raw.suggestion === 'string' && raw.suggestion.trim()
      ? { suggestion: raw.suggestion.trim() }
      : {}),
  };
}

export function hasActiveBrokerBlockers(details: BrokerBlockingDetails | undefined): boolean {
  if (!details) return false;
  return (
    details.activeSessions > 0 ||
    details.activeOperations > 0 ||
    details.unsettledReceipts > 0 ||
    details.unackedDurableEvents > 0 ||
    details.unknownRuntimes > 0 ||
    details.blockingSessions.length > 0 ||
    details.blockingRuntimes.length > 0
  );
}

function sessionStateLabel(state: BrokerBlockingSessionState, isEn: boolean): string {
  switch (state) {
    case 'waiting-approval':
      return isEn ? 'waiting approval' : '待审批';
    case 'waiting-input':
      return isEn ? 'waiting input' : '待回答';
    case 'in-flight':
      return isEn ? 'in-flight request' : '处理中请求';
    case 'running':
      return isEn ? 'running' : '运行中';
  }
}

function runtimeReasonLabel(reason: BrokerBlockingRuntimeReason, isEn: boolean): string {
  switch (reason) {
    case 'list-timeout':
      return isEn ? 'status probe timed out' : '状态探测超时';
    case 'list-failed':
      return isEn ? 'status probe failed' : '状态探测失败';
    case 'list-incomplete':
      return isEn ? 'incomplete runtime scan' : '状态扫描不完整';
    case 'in-flight-operation':
      return isEn ? 'in-flight operation' : '有未完成操作';
    case 'active-session':
      return isEn ? 'active session' : '有活跃会话';
  }
}

export function formatBrokerBlockingSummary(
  details: BrokerBlockingDetails | undefined,
  isEn: boolean,
): string {
  if (!details) {
    return isEn
      ? 'The runtime broker needs to reload before creating or forking sessions.'
      : '运行时托管进程需要重载后才可继续新建或派生会话。';
  }

  if (!hasActiveBrokerBlockers(details)) {
    return isEn
      ? 'No active blocking sessions. Reload the runtime to resume creating or forking sessions.'
      : '当前无活跃阻塞会话，点击重载即可恢复新建或派生会话。';
  }

  const parts: string[] = [];
  if (details.blockingSessions.length > 0) {
    const shown = details.blockingSessions.slice(0, 3).map((item) => {
      const state = sessionStateLabel(item.state, isEn);
      return item.title ? `${item.agent} (${state} · ${item.title})` : `${item.agent} (${state})`;
    });
    const extra = details.blockingSessions.length - shown.length;
    const suffix = extra > 0 ? (isEn ? ` +${extra} more` : ` 等 ${extra} 项`) : '';
    parts.push(
      isEn
        ? `Active sessions: ${shown.join(', ')}${suffix}`
        : `阻塞会话：${shown.join('、')}${suffix}`,
    );
  } else if (details.activeSessions > 0) {
    parts.push(
      isEn ? `${details.activeSessions} active session(s)` : `${details.activeSessions} 个活跃会话`,
    );
  }

  const uncertain = details.blockingRuntimes.filter(
    (item) =>
      item.reason === 'list-timeout' ||
      item.reason === 'list-failed' ||
      item.reason === 'list-incomplete',
  );
  if (uncertain.length > 0) {
    const labels = uncertain.map(
      (item) => `${item.agent} (${runtimeReasonLabel(item.reason, isEn)})`,
    );
    parts.push(
      isEn ? `Unconfirmed runtime(s): ${labels.join(', ')}` : `状态待确认：${labels.join('、')}`,
    );
  } else if (details.unknownRuntimes > 0) {
    parts.push(
      isEn
        ? `${details.unknownRuntimes} runtime(s) status unconfirmed`
        : `${details.unknownRuntimes} 个运行时状态暂不可确认`,
    );
  }

  if (details.unackedDurableEvents > 0 || details.unsettledReceipts > 0) {
    parts.push(isEn ? 'Pending unconfirmed events or receipts' : '仍有待确认事件或未结算回执');
  }

  const waitingApprovalCount = Math.max(
    details.pendingApprovals,
    details.blockingSessions.filter((item) => item.state === 'waiting-approval').length,
  );
  if (waitingApprovalCount > 0) {
    parts.push(
      isEn
        ? `${waitingApprovalCount} session(s) paused waiting for approval — resolve or interrupt to unblock reload (enabling default Full Access prevents background stalls)`
        : `其中 ${waitingApprovalCount} 个会话停在待审批，处理或中断后即可自动热重载（建议开启默认「完全访问」避免后台会话卡死）`,
    );
  }

  return parts.join(isEn ? ' · ' : '；');
}
