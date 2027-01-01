import {
  CLI_NOT_INSTALLED_CODE,
  isIncompleteCatalogIssue,
  PierError,
  sanitizeDefaultSessionTitle,
  type BrokerBlockingDetails,
  type BrokerBlockingRuntime,
  type BrokerBlockingSession,
  type NativeSession,
} from '@ai-pier/core';
import type { Binding } from '@ai-pier/core/service';
import {
  DEFAULT_STATUS_PROBE_TIMEOUT_MS,
  type BrokerMethod,
  type BrokerOperationRecord,
  type BrokerRuntimeFailure,
  type BrokerStatus,
  type RuntimeFingerprint,
} from './runtime-broker-protocol.ts';

export interface BrokerMetaSnapshot {
  pid: number;
  epoch: string;
  socketPath: string;
  startedAt: string;
  brokerVersion: string;
}

export interface HostedRuntimeProbeTarget {
  agent: string;
  binding: Binding;
  prefix: string;
  fingerprint: RuntimeFingerprint;
  /** True only after a write method was invoked on this runtime in this broker process. */
  writeTouched: boolean;
  /** Native session IDs driven by write/stream operations in this broker process. */
  managedSessions: Set<string>;
  reachable: boolean;
}

export interface InFlightOperationMeta {
  requestId: string;
  agent: string;
  method: BrokerMethod;
  nativeId?: string;
}

export interface ProbeBrokerStatusInput {
  meta: BrokerMetaSnapshot;
  hosted: ReadonlyMap<string, HostedRuntimeProbeTarget>;
  operations: ReadonlyMap<string, BrokerOperationRecord>;
  operationMeta: ReadonlyMap<string, InFlightOperationMeta>;
  unackedDurableEvents: number;
  pendingBindings: number;
  changed: boolean;
  runtimeFailures?: BrokerRuntimeFailure[];
  perRuntimeTimeoutMs?: number;
  log: (event: string, extra?: Record<string, unknown>) => void;
}

type RuntimeProbeOutcome =
  | { kind: 'ok'; list: NativeSession[]; hadIssue: boolean }
  | { kind: 'timeout' }
  | { kind: 'error'; code?: string };

const ACTIVE_SESSION_STATES = new Set(['running', 'waiting-approval', 'waiting-input']);
const MAX_TITLE_CHARS = 80;

async function probeSingleRuntime(
  runtime: HostedRuntimeProbeTarget,
  timeoutMs: number,
): Promise<RuntimeProbeOutcome> {
  let hadIssue = false;
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const listPromise = Promise.resolve()
    .then(() =>
      runtime.binding.adapter.list((error) => {
        if (error.code !== 'source_identity_conflict' && isIncompleteCatalogIssue(error)) {
          hadIssue = true;
        }
      }, 'indexed'),
    )
    .then(
      (list): RuntimeProbeOutcome => ({ kind: 'ok', list, hadIssue }),
      (error): RuntimeProbeOutcome => ({
        kind: 'error',
        code: error instanceof PierError ? error.code : undefined,
      }),
    );

  if (timeoutMs <= 0) return listPromise;

  const timeoutPromise = new Promise<RuntimeProbeOutcome>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve({ kind: 'timeout' });
    }, timeoutMs);
    timer.unref();
  });

  try {
    const outcome = await Promise.race([listPromise, timeoutPromise]);
    if (timedOut) {
      // Attach a noop rejection handler in case the slow list rejects later.
      void listPromise.catch(() => undefined);
    }
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}

function summarizeTitle(raw: string | undefined): string | undefined {
  const trimmed = raw ? sanitizeDefaultSessionTitle(raw).trim() : '';
  if (!trimmed) return undefined;
  return trimmed.length > MAX_TITLE_CHARS ? trimmed.slice(0, MAX_TITLE_CHARS - 1) + '…' : trimmed;
}

export async function probeBrokerStatus({
  meta,
  hosted,
  operations,
  operationMeta,
  unackedDurableEvents,
  pendingBindings,
  changed,
  runtimeFailures,
  perRuntimeTimeoutMs = DEFAULT_STATUS_PROBE_TIMEOUT_MS,
  log,
}: ProbeBrokerStatusInput): Promise<BrokerStatus> {
  const inFlightOps: InFlightOperationMeta[] = [];
  const inFlightCountByAgent = new Map<string, number>();
  const inFlightBySession = new Set<string>();

  for (const [requestId, op] of operations) {
    if (op.state !== 'in_flight') continue;
    const detail = operationMeta.get(requestId);
    if (detail) {
      inFlightOps.push(detail);
      inFlightCountByAgent.set(detail.agent, (inFlightCountByAgent.get(detail.agent) ?? 0) + 1);
      if (detail.nativeId) inFlightBySession.add(`${detail.agent}\0${detail.nativeId}`);
    }
  }

  // Only probe runtimes that this broker has actually driven via write operations,
  // still tracks in managedSessions, or currently has in-flight operations on.
  // Untouched runtimes hold no broker-managed turns and must never stall or wedge shutdown.
  const targets = [...hosted.values()].filter(
    (runtime) =>
      runtime.writeTouched ||
      runtime.managedSessions.size > 0 ||
      (inFlightCountByAgent.get(runtime.agent) ?? 0) > 0,
  );

  const outcomes = await Promise.all(
    targets.map((runtime) => probeSingleRuntime(runtime, perRuntimeTimeoutMs)),
  );

  let pendingApprovals = 0;
  let pendingQuestions = 0;
  let activeSessions = 0;
  let unknownRuntimes = 0;
  const blockingRuntimes: BrokerBlockingRuntime[] = [];
  const blockingSessions: BrokerBlockingSession[] = [];
  const blockingSessionKeys = new Set<string>();
  const blockingRuntimeByAgent = new Map<string, BrokerBlockingRuntime>();

  const upsertBlockingRuntime = (entry: BrokerBlockingRuntime) => {
    const existing = blockingRuntimeByAgent.get(entry.agent);
    if (!existing) {
      blockingRuntimeByAgent.set(entry.agent, entry);
      blockingRuntimes.push(entry);
      return;
    }
    if (entry.activeSessions) {
      existing.activeSessions = (existing.activeSessions ?? 0) + entry.activeSessions;
    }
    if (entry.activeOperations) {
      existing.activeOperations = (existing.activeOperations ?? 0) + entry.activeOperations;
    }
  };

  for (const [index, outcome] of outcomes.entries()) {
    const runtime = targets[index]!;
    if (outcome.kind === 'ok') {
      runtime.reachable = true;
      const seenIds = new Set<string>();
      let runtimeActiveSessions = 0;

      for (const session of outcome.list) {
        seenIds.add(session.nativeId);
        // Only sessions driven by this broker process can block broker replacement.
        // External sessions observed from Desktop App / CLI live outside this broker.
        if (!runtime.managedSessions.has(session.nativeId)) continue;
        const state = session.activity?.state;
        if (state && ACTIVE_SESSION_STATES.has(state)) {
          runtimeActiveSessions += 1;
          activeSessions += 1;
          if (state === 'waiting-approval') pendingApprovals += 1;
          else if (state === 'waiting-input') pendingQuestions += 1;
          const sessionKey = `${runtime.agent}\0${session.nativeId}`;
          blockingSessionKeys.add(sessionKey);
          const title = summarizeTitle(session.title);
          blockingSessions.push({
            agent: runtime.agent,
            sessionId: `${runtime.prefix}.${session.nativeId}`,
            nativeId: session.nativeId,
            ...(title ? { title } : {}),
            state: state as BrokerBlockingSession['state'],
          });
        } else if (
          !session.activity?.waiting?.length &&
          !inFlightBySession.has(`${runtime.agent}\0${session.nativeId}`)
        ) {
          // Prune settled broker sessions so a later external turn in the same
          // session is never misattributed to this broker.
          runtime.managedSessions.delete(session.nativeId);
        }
      }

      if (!outcome.hadIssue) {
        for (const managedId of [...runtime.managedSessions]) {
          if (!seenIds.has(managedId) && !inFlightBySession.has(`${runtime.agent}\0${managedId}`)) {
            runtime.managedSessions.delete(managedId);
          }
        }
      }

      if (outcome.hadIssue) {
        unknownRuntimes += 1;
        upsertBlockingRuntime({
          agent: runtime.agent,
          reason: 'list-incomplete',
          ...(runtimeActiveSessions > 0 ? { activeSessions: runtimeActiveSessions } : {}),
        });
      } else if (runtimeActiveSessions > 0) {
        upsertBlockingRuntime({
          agent: runtime.agent,
          reason: 'active-session',
          activeSessions: runtimeActiveSessions,
        });
      }
    } else if (outcome.kind === 'timeout') {
      log('status_list_timeout', { agent: runtime.agent, timeoutMs: perRuntimeTimeoutMs });
      unknownRuntimes += 1;
      upsertBlockingRuntime({ agent: runtime.agent, reason: 'list-timeout' });
    } else if (
      outcome.code === CLI_NOT_INSTALLED_CODE &&
      runtime.managedSessions.size === 0 &&
      (inFlightCountByAgent.get(runtime.agent) ?? 0) === 0
    ) {
      // A missing CLI binary cannot host active managed turns; do not wedge
      // graceful broker replacement (e.g. after installing the CLI and updating PATH).
      runtime.reachable = true;
    } else {
      log('status_list_failed', {
        agent: runtime.agent,
        ...(outcome.code ? { code: outcome.code } : {}),
      });
      unknownRuntimes += 1;
      upsertBlockingRuntime({ agent: runtime.agent, reason: 'list-failed' });
    }
  }

  for (const op of inFlightOps) {
    const runtime = hosted.get(op.agent);
    const key = op.nativeId ? `${op.agent}\0${op.nativeId}` : undefined;
    if (!key || !blockingSessionKeys.has(key)) {
      if (key) blockingSessionKeys.add(key);
      blockingSessions.push({
        agent: op.agent,
        ...(op.nativeId && runtime ? { sessionId: `${runtime.prefix}.${op.nativeId}` } : {}),
        ...(op.nativeId ? { nativeId: op.nativeId } : {}),
        state: 'in-flight',
      });
    }
  }

  for (const [agent, count] of inFlightCountByAgent) {
    upsertBlockingRuntime({
      agent,
      reason: 'in-flight-operation',
      activeOperations: count,
    });
  }

  const activeOperations = [...operations.values()].filter((op) => op.state === 'in_flight').length;
  const unsettledReceipts = operations.size - activeOperations;
  const pendingWork = operations.size > 0 || pendingBindings > 0 || unackedDurableEvents > 0;
  const busy = activeSessions > 0 || unknownRuntimes > 0 || pendingWork;
  const pendingUpgrade = changed && busy;
  const reloadRecommended = changed && !busy;

  const suggestion = pendingUpgrade
    ? '执行 `pier runtime status` 查看阻塞会话，待活跃会话结束后执行 `pier runtime reload`（确认安全后可执行 `pier runtime reload --force` 强制重载）。'
    : reloadRecommended
      ? '当前无活跃阻塞会话，可直接执行 `pier runtime reload` 重载运行时托管进程。'
      : undefined;

  const runtimeFingerprints = [...hosted.entries()].map(([id, runtime]) => ({
    id,
    module: runtime.fingerprint.module,
    mtimeMs: runtime.fingerprint.mtimeMs,
    size: runtime.fingerprint.size,
    optionsJson: runtime.fingerprint.optionsJson,
  }));

  return {
    ...meta,
    running: true,
    runtimeFingerprints,
    ...(runtimeFailures?.length ? { runtimeFailures } : {}),
    agents: [...hosted.keys()],
    activeOperations,
    unsettledReceipts,
    activeSessions,
    unknownRuntimes,
    unackedDurableEvents,
    pendingBindings,
    pendingApprovals,
    pendingQuestions,
    pendingUpgrade,
    reloadRecommended,
    blockingRuntimes,
    blockingSessions,
    ...(suggestion ? { suggestion } : {}),
  };
}

export function extractBlockingDetails(status: BrokerStatus): BrokerBlockingDetails {
  return {
    activeSessions: status.activeSessions,
    activeOperations: status.activeOperations,
    unsettledReceipts: status.unsettledReceipts,
    unackedDurableEvents: status.unackedDurableEvents,
    pendingBindings: status.pendingBindings ?? 0,
    pendingApprovals: status.pendingApprovals,
    pendingQuestions: status.pendingQuestions,
    unknownRuntimes: status.unknownRuntimes,
    blockingRuntimes: status.blockingRuntimes,
    blockingSessions: status.blockingSessions,
    pendingUpgrade: status.pendingUpgrade,
    reloadRecommended: status.reloadRecommended,
    ...(status.suggestion ? { suggestion: status.suggestion } : {}),
  };
}

function summarizeBlockingAgents(status: BrokerStatus): string {
  const agents = [...new Set(status.blockingRuntimes.map((item) => item.agent))];
  return agents.join('、');
}

export function buildReloadRequiredError(status: BrokerStatus): PierError {
  const details = extractBlockingDetails(status);
  const agents = summarizeBlockingAgents(status);
  let message: string;
  if (status.activeSessions > 0) {
    const scope = agents ? `（${agents}）` : '';
    message = `该运行时已从当前配置移除，托管进程待重载，但当前仍有 ${status.activeSessions} 个活跃会话${scope}尚未结束。请运行 \`pier runtime status\` 查看阻塞会话，待其结束后运行 \`pier runtime reload\`（确认安全后可加 \`pier runtime reload --force\`）。`;
  } else if (status.unknownRuntimes > 0) {
    const scope = agents ? `（${agents}）` : '';
    message = `该运行时已从当前配置移除，托管进程待重载，部分运行时${scope}状态暂不可确认。请运行 \`pier runtime status\` 检查状态，稍后重试或运行 \`pier runtime reload\`（必要时 \`pier runtime reload --force\`）。`;
  } else if (
    status.activeOperations > 0 ||
    status.unsettledReceipts > 0 ||
    status.unackedDurableEvents > 0 ||
    (status.pendingBindings ?? 0) > 0
  ) {
    message =
      '该运行时已从当前配置移除，托管进程待重载，仍有未完成操作或待确认事件。请运行 `pier runtime status` 查看进度，待收尾后运行 `pier runtime reload`（必要时 `pier runtime reload --force`）。';
  } else {
    message =
      '该运行时已从当前配置移除，运行时托管进程待重载。请运行 `pier runtime status` 确认状态并执行 `pier runtime reload`（必要时 `pier runtime reload --force`）完成清理。';
  }
  return new PierError('runtime_reload_required', message, 409, undefined, details);
}

export function buildRuntimeBusyError(status: BrokerStatus): PierError {
  const details = extractBlockingDetails(status);
  const agents = summarizeBlockingAgents(status);
  let message: string;
  if (status.unknownRuntimes > 0) {
    const scope = agents ? `（${agents}）` : '';
    message = `部分运行时${scope}状态暂不可确认，无法安全停止，请稍后重试或使用 --force。`;
  } else if (status.activeSessions > 0) {
    const scope = agents ? `（${agents}）` : '';
    message = `运行时仍有 ${status.activeSessions} 个活跃会话${scope}尚未结束，请先完成或使用 --force。`;
  } else {
    message = '运行时仍有活跃会话、未确认事件或未完成操作，请先完成或使用 --force。';
  }
  return new PierError('runtime_busy', message, 409, undefined, details);
}
