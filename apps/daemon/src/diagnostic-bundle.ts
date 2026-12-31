import { arch as osArch, platform as osPlatform } from 'node:os';
import {
  normalizeActivityTransientNotice,
  type Detail,
  type DeviceConnectionError,
  type Session,
} from '@ai-pier/core';
import {
  clampSingleLine,
  collectFocusedLogSlices,
  DEFAULT_LOG_TAIL_BYTES,
  DEFAULT_MAX_LOG_LINE_CHARS,
  DEFAULT_MAX_STATUS_LOG_LINES,
  DEFAULT_MAX_TOTAL_LOG_LINES,
  readTailLines,
  redactDiagnosticText,
  redactLogLine,
  type DiagnosticLogEntry,
  type DiagnosticLogFileStatus,
  type DiagnosticLogMatch,
  type DiagnosticLogSource,
  type DiagnosticLogSourceStatus,
  type FocusedLogSliceResult,
  type TailReadResult,
} from './diagnostic-redaction.ts';
import type { UpgradeState } from './upgrade-state.ts';

export {
  collectFocusedLogSlices,
  DEFAULT_LOG_TAIL_BYTES,
  DEFAULT_MAX_LOG_LINE_CHARS,
  DEFAULT_MAX_STATUS_LOG_LINES,
  DEFAULT_MAX_TOTAL_LOG_LINES,
  readTailLines,
  redactDiagnosticText,
  redactLogLine,
  type DiagnosticLogEntry,
  type DiagnosticLogFileStatus,
  type DiagnosticLogMatch,
  type DiagnosticLogSource,
  type DiagnosticLogSourceStatus,
  type FocusedLogSliceResult,
  type TailReadResult,
};

export interface DiagnosticPluginInfo {
  id: string;
  version?: string;
  enabled?: boolean;
  active?: boolean;
  failure?: string;
}

export interface DiagnosticRuntimeInfo {
  agent: string;
  package?: string;
  version?: string;
  active?: boolean;
  degraded?: boolean;
  warning?: string;
  failure?: string;
}

export interface DiagnosticUpgradeInfo {
  phase: string;
  kind: string;
  fromVersion: string;
  targetVersion: string;
  updatedAt: string;
  lastError?: string | null;
}

export interface DiagnosticRuntimeBrokerInfo {
  running: boolean;
  hosted: boolean;
  brokerVersion?: string;
  hostVersion?: string;
  pendingUpgrade: boolean;
  reloadRecommended: boolean;
  activeSessions: number;
  activeOperations: number;
  blockingSessionCount: number;
  blockingRuntimes?: string[];
  error?: string;
}

export interface DiagnosticSessionFocus {
  sessionId: string;
  agent?: string;
  agentLabel?: string;
  provider?: string;
  activity?: {
    state: string;
    since?: string;
    focus?: { text: string; since?: string };
    waiting?: Array<{ kind: string; count?: number; since?: string }>;
    transientNotice?: { kind: string; message: string; attempt?: number; at?: string };
  };
  access?: {
    mode: string;
    reason?: string;
    reasonCode?: string;
  };
  canReview?: boolean;
  canFork?: boolean;
  interruptibleTurnId?: string;
  replySelection?: {
    model?: string;
    effort?: string;
    permissionMode?: string;
    provider?: string;
  };
  lastReplyModel?: string;
  approvalCount?: number;
  staleApproval?: boolean;
  lookupError?: string;
}

export interface DiagnosticUplinkErrorInfo {
  id: string;
  name?: string;
  origin: string;
  connection: string;
  lastError: DeviceConnectionError;
}

export interface DiagnosticDaemonInfo {
  version: string;
  role: 'hub' | 'node';
  online: boolean;
  connection?: string;
  hubLastError?: DeviceConnectionError;
  uplinkErrors?: DiagnosticUplinkErrorInfo[];
  daemonReachable?: boolean;
  daemonError?: string;
  daemonHttpError?: string;
  deviceCount?: number;
  onlineDeviceCount?: number;
  platform?: string;
  arch?: string;
  nodeVersion?: string;
}

export interface DiagnosticBundle {
  schemaVersion: 1;
  generatedAt: string;
  redacted: true;
  scope: 'admin' | 'user';
  context?: {
    sessionId?: string;
    requestId?: string;
    errorMessage?: string;
  };
  environment: {
    version: string;
    platform: string;
    arch: string;
    nodeVersion: string;
    role: 'hub' | 'node';
    online: boolean;
    connection?: string;
    hubLastError?: DeviceConnectionError;
    uplinkErrors?: DiagnosticUplinkErrorInfo[];
    daemonReachable?: boolean;
    daemonError?: string;
    daemonHttpError?: string;
    deviceCount?: number;
    onlineDeviceCount?: number;
  };
  plugins?: DiagnosticPluginInfo[];
  runtimes?: DiagnosticRuntimeInfo[];
  runtimeBroker?: DiagnosticRuntimeBrokerInfo;
  upgradeState?: DiagnosticUpgradeInfo;
  session?: DiagnosticSessionFocus;
  logs: DiagnosticLogEntry[];
  logSources?: DiagnosticLogSourceStatus[];
  logsOmittedReason?: 'non-admin' | 'unavailable';
}

export interface BuildDiagnosticBundleInput {
  stateDir?: string;
  sessionId?: string;
  requestId?: string;
  errorMessage?: string;
  scope?: 'admin' | 'user';
  includeLogs?: boolean;
  maxLogTailBytes?: number;
  maxStatusLogLines?: number;
  maxTotalLogLines?: number;
  daemonInfo: DiagnosticDaemonInfo;
  sessions?: readonly (Detail | Session)[];
  sessionLookupError?: string;
  runtimes?: readonly DiagnosticRuntimeInfo[];
  runtimeBroker?: DiagnosticRuntimeBrokerInfo;
  plugins?: readonly DiagnosticPluginInfo[];
  upgradeState?: UpgradeState | DiagnosticUpgradeInfo;
  generatedAt?: string;
}

function isDetail(item: Detail | Session): item is Detail {
  return 'session' in item && 'access' in item;
}

function extractSessionFocus(
  sessionId: string,
  sessions?: readonly (Detail | Session)[],
  lookupError?: string,
): DiagnosticSessionFocus {
  const found = sessions?.find((item) =>
    isDetail(item) ? item.session.id === sessionId : item.id === sessionId,
  );
  if (!found) {
    return {
      sessionId,
      ...(lookupError && { lookupError: clampSingleLine(redactDiagnosticText(lookupError), 200) }),
    };
  }
  const session = isDetail(found) ? found.session : found;
  const notice = normalizeActivityTransientNotice(session.activity);
  const activity = session.activity
    ? {
        state: session.activity.state,
        ...(session.activity.since && { since: session.activity.since }),
        ...(session.activity.focus && {
          focus: {
            text: clampSingleLine(redactDiagnosticText(session.activity.focus.text), 120),
            ...(session.activity.focus.since && { since: session.activity.focus.since }),
          },
        }),
        ...(session.activity.waiting?.length && {
          waiting: session.activity.waiting.slice(0, 20).map((item) => ({
            kind: item.kind,
            ...(item.count !== undefined && { count: item.count }),
            ...(item.since && { since: item.since }),
          })),
        }),
        ...(notice && {
          transientNotice: {
            kind: notice.kind,
            message: clampSingleLine(redactDiagnosticText(notice.message), 200),
            ...(notice.attempt !== undefined && { attempt: notice.attempt }),
            ...(notice.at && { at: notice.at }),
          },
        }),
      }
    : undefined;

  if (!isDetail(found)) {
    return {
      sessionId: session.id,
      agent: session.agent,
      ...(session.agentLabel && { agentLabel: session.agentLabel }),
      ...(session.provider && { provider: session.provider }),
      ...(activity && { activity }),
      ...(lookupError && { lookupError: clampSingleLine(redactDiagnosticText(lookupError), 200) }),
    };
  }

  const access: DiagnosticSessionFocus['access'] =
    found.access.mode === 'read-only'
      ? {
          mode: found.access.mode,
          ...(found.access.reason && {
            reason: clampSingleLine(redactDiagnosticText(found.access.reason), 200),
          }),
          ...(found.access.reasonCode && { reasonCode: found.access.reasonCode }),
        }
      : { mode: found.access.mode };

  const replySelection = found.replySelection
    ? {
        ...(found.replySelection.model && { model: found.replySelection.model }),
        ...(found.replySelection.effort && { effort: found.replySelection.effort }),
        ...(found.replySelection.permissionMode && {
          permissionMode: found.replySelection.permissionMode,
        }),
        ...(found.replySelection.provider && { provider: found.replySelection.provider }),
      }
    : undefined;

  return {
    sessionId: session.id,
    agent: session.agent,
    ...(session.agentLabel && { agentLabel: session.agentLabel }),
    ...(found.provider || session.provider ? { provider: found.provider ?? session.provider } : {}),
    ...(activity && { activity }),
    access,
    canReview: Boolean(found.canReview),
    canFork: Boolean(found.canFork),
    ...(found.interruptibleTurnId && { interruptibleTurnId: found.interruptibleTurnId }),
    ...(replySelection && Object.keys(replySelection).length > 0 && { replySelection }),
    ...(found.lastReplyModel && { lastReplyModel: found.lastReplyModel }),
    ...(found.approvals?.length !== undefined && { approvalCount: found.approvals.length }),
    ...(found.staleApproval && { staleApproval: true }),
    ...(lookupError && { lookupError: clampSingleLine(redactDiagnosticText(lookupError), 200) }),
  };
}

function sanitizePlugins(plugins?: readonly DiagnosticPluginInfo[]): DiagnosticPluginInfo[] {
  return (plugins ?? []).map((item) => ({
    id: item.id,
    ...(item.version && { version: item.version }),
    ...(item.enabled !== undefined && { enabled: item.enabled }),
    ...(item.active !== undefined && { active: item.active }),
    ...(item.failure && { failure: clampSingleLine(redactDiagnosticText(item.failure), 240) }),
  }));
}

function sanitizeRuntimes(runtimes?: readonly DiagnosticRuntimeInfo[]): DiagnosticRuntimeInfo[] {
  return (runtimes ?? []).map((item) => ({
    agent: item.agent,
    ...(item.package && { package: item.package }),
    ...(item.version && { version: item.version }),
    ...(item.active !== undefined && { active: item.active }),
    ...(item.degraded !== undefined && { degraded: item.degraded }),
    ...(item.warning && { warning: clampSingleLine(redactDiagnosticText(item.warning), 240) }),
    ...(item.failure && { failure: clampSingleLine(redactDiagnosticText(item.failure), 240) }),
  }));
}

function sanitizeRuntimeBroker(
  broker?: DiagnosticRuntimeBrokerInfo,
): DiagnosticRuntimeBrokerInfo | undefined {
  if (!broker) return undefined;
  return {
    running: Boolean(broker.running),
    hosted: Boolean(broker.hosted),
    ...(broker.brokerVersion && {
      brokerVersion: clampSingleLine(redactDiagnosticText(broker.brokerVersion), 64),
    }),
    ...(broker.hostVersion && {
      hostVersion: clampSingleLine(redactDiagnosticText(broker.hostVersion), 64),
    }),
    pendingUpgrade: Boolean(broker.pendingUpgrade),
    reloadRecommended: Boolean(broker.reloadRecommended),
    activeSessions: Math.max(0, Math.trunc(broker.activeSessions || 0)),
    activeOperations: Math.max(0, Math.trunc(broker.activeOperations || 0)),
    blockingSessionCount: Math.max(0, Math.trunc(broker.blockingSessionCount || 0)),
    ...(broker.blockingRuntimes?.length && {
      blockingRuntimes: broker.blockingRuntimes
        .slice(0, 20)
        .map((item) => clampSingleLine(redactDiagnosticText(item), 64)),
    }),
    ...(broker.error && { error: clampSingleLine(redactDiagnosticText(broker.error), 240) }),
  };
}

function sanitizeUpgrade(
  upgradeState?: UpgradeState | DiagnosticUpgradeInfo,
): DiagnosticUpgradeInfo | undefined {
  if (!upgradeState) return undefined;
  return {
    phase: upgradeState.phase,
    kind: upgradeState.kind,
    fromVersion: upgradeState.fromVersion,
    targetVersion: upgradeState.targetVersion,
    updatedAt: upgradeState.updatedAt,
    ...(upgradeState.lastError !== undefined && {
      lastError: upgradeState.lastError
        ? clampSingleLine(redactDiagnosticText(upgradeState.lastError), 240)
        : null,
    }),
  };
}

export async function buildDiagnosticBundle(
  input: BuildDiagnosticBundleInput,
): Promise<DiagnosticBundle> {
  const scope = input.scope ?? 'admin';
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const sessionId = input.sessionId?.trim() || undefined;
  const requestId = input.requestId?.trim() || undefined;
  const errorMessage = input.errorMessage?.trim()
    ? clampSingleLine(redactDiagnosticText(input.errorMessage), 300)
    : undefined;

  const isAdmin = scope === 'admin';
  const shouldReadLogs = isAdmin && input.includeLogs !== false && Boolean(input.stateDir);
  const logResult = shouldReadLogs
    ? await collectFocusedLogSlices({
        stateDir: input.stateDir!,
        sessionId,
        requestId,
        maxLogTailBytes: input.maxLogTailBytes,
        maxStatusLogLines: input.maxStatusLogLines,
        maxTotalLogLines: input.maxTotalLogLines,
      })
    : undefined;
  const logs = logResult?.entries ?? [];
  const logSources = logResult?.sources;

  const sanitizeConnError = (err: DeviceConnectionError): DeviceConnectionError => ({
    code: err.code,
    message: clampSingleLine(redactDiagnosticText(err.message), 240),
    ...(err.hint && { hint: clampSingleLine(redactDiagnosticText(err.hint), 240) }),
    at: err.at,
    ...(err.httpStatus !== undefined && { httpStatus: err.httpStatus }),
  });

  const hubLastError =
    isAdmin && input.daemonInfo.hubLastError
      ? sanitizeConnError(input.daemonInfo.hubLastError)
      : undefined;
  const uplinkErrors =
    isAdmin && input.daemonInfo.uplinkErrors?.length
      ? input.daemonInfo.uplinkErrors.map((item) => ({
          id: item.id,
          ...(item.name && { name: clampSingleLine(redactDiagnosticText(item.name), 120) }),
          origin: clampSingleLine(redactDiagnosticText(item.origin), 200),
          connection: item.connection,
          lastError: sanitizeConnError(item.lastError),
        }))
      : undefined;

  const environment: DiagnosticBundle['environment'] = {
    version: input.daemonInfo.version,
    platform: input.daemonInfo.platform ?? osPlatform(),
    arch: input.daemonInfo.arch ?? osArch(),
    nodeVersion: input.daemonInfo.nodeVersion ?? process.version,
    role: input.daemonInfo.role,
    online: input.daemonInfo.online,
    ...(input.daemonInfo.connection && { connection: input.daemonInfo.connection }),
    ...(hubLastError && { hubLastError }),
    ...(uplinkErrors && { uplinkErrors }),
    ...(input.daemonInfo.daemonReachable !== undefined && {
      daemonReachable: input.daemonInfo.daemonReachable,
    }),
    ...(input.daemonInfo.daemonError && {
      daemonError: clampSingleLine(redactDiagnosticText(input.daemonInfo.daemonError), 240),
    }),
    ...(input.daemonInfo.daemonHttpError && {
      daemonHttpError: clampSingleLine(redactDiagnosticText(input.daemonInfo.daemonHttpError), 240),
    }),
    ...(isAdmin &&
      input.daemonInfo.deviceCount !== undefined && { deviceCount: input.daemonInfo.deviceCount }),
    ...(isAdmin &&
      input.daemonInfo.onlineDeviceCount !== undefined && {
        onlineDeviceCount: input.daemonInfo.onlineDeviceCount,
      }),
  };

  const context =
    sessionId || requestId || errorMessage
      ? {
          ...(sessionId && { sessionId }),
          ...(requestId && { requestId }),
          ...(errorMessage && { errorMessage }),
        }
      : undefined;

  const session = sessionId
    ? extractSessionFocus(sessionId, input.sessions, input.sessionLookupError)
    : undefined;

  return {
    schemaVersion: 1,
    generatedAt,
    redacted: true,
    scope,
    ...(context && { context }),
    environment,
    ...(isAdmin && { plugins: sanitizePlugins(input.plugins) }),
    ...(isAdmin && { runtimes: sanitizeRuntimes(input.runtimes) }),
    ...(isAdmin &&
      input.runtimeBroker && { runtimeBroker: sanitizeRuntimeBroker(input.runtimeBroker) }),
    ...(isAdmin && input.upgradeState && { upgradeState: sanitizeUpgrade(input.upgradeState) }),
    ...(session && { session }),
    logs,
    ...(logSources && { logSources }),
    ...(!isAdmin
      ? { logsOmittedReason: 'non-admin' as const }
      : !input.stateDir
        ? { logsOmittedReason: 'unavailable' as const }
        : {}),
  };
}

export {
  formatDiagnosticMarkdown,
  MAX_DIAGNOSTIC_PROMPT_PREFIX_CHARS,
  normalizeDiagnosticPromptPrefix,
  type FormatDiagnosticMarkdownOptions,
} from './diagnostic-markdown.ts';
