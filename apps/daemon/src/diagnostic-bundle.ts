import { arch as osArch, platform as osPlatform } from 'node:os';
import type { Detail, Session } from '@ai-pier/core';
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

export interface DiagnosticDaemonInfo {
  version: string;
  role: 'hub' | 'node';
  online: boolean;
  connection?: string;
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
    daemonReachable?: boolean;
    daemonError?: string;
    daemonHttpError?: string;
    deviceCount?: number;
    onlineDeviceCount?: number;
  };
  plugins?: DiagnosticPluginInfo[];
  runtimes?: DiagnosticRuntimeInfo[];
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

  const environment: DiagnosticBundle['environment'] = {
    version: input.daemonInfo.version,
    platform: input.daemonInfo.platform ?? osPlatform(),
    arch: input.daemonInfo.arch ?? osArch(),
    nodeVersion: input.daemonInfo.nodeVersion ?? process.version,
    role: input.daemonInfo.role,
    online: input.daemonInfo.online,
    ...(input.daemonInfo.connection && { connection: input.daemonInfo.connection }),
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

export function formatDiagnosticMarkdown(bundle: DiagnosticBundle): string {
  const lines: string[] = [];
  const env = bundle.environment;
  lines.push('### AI Pier 诊断线索（已自动脱敏，不含对话正文与密钥）');
  lines.push(
    `- **时间**: \`${bundle.generatedAt}\` · **版本**: \`${env.version}\` · **环境**: \`${env.platform}/${env.arch}\` · **Node**: \`${env.nodeVersion}\``,
  );
  const roleParts = [`角色=${env.role}`, `在线=${env.online ? 'yes' : 'no'}`];
  if (env.connection) roleParts.push(`连接=${env.connection}`);
  if (env.daemonReachable === false) roleParts.push('Daemon=offline');
  else if (env.daemonHttpError) roleParts.push('Daemon=reachable (HTTP error)');
  if (env.deviceCount !== undefined) {
    roleParts.push(`设备=${env.onlineDeviceCount ?? 0}/${env.deviceCount} 在线`);
  }
  lines.push(`- **运行态**: ${roleParts.join(' · ')}`);
  if (env.daemonError) lines.push(`- **Daemon 状态异常**: \`${env.daemonError}\``);
  if (env.daemonHttpError) lines.push(`- **Daemon 接口异常**: \`${env.daemonHttpError}\``);

  if (bundle.context?.requestId || bundle.context?.errorMessage) {
    const parts: string[] = [];
    if (bundle.context.requestId) parts.push(`requestId=\`${bundle.context.requestId}\``);
    if (bundle.context.errorMessage) parts.push(`错误=\`${bundle.context.errorMessage}\``);
    lines.push(`- **触发上下文**: ${parts.join(' · ')}`);
  }

  if (bundle.session) {
    const s = bundle.session;
    lines.push('');
    lines.push('#### 聚焦会话元数据');
    const idParts = [`sessionId=\`${s.sessionId}\``];
    if (s.agent) idParts.push(`agent=\`${s.agent}\``);
    if (s.provider) idParts.push(`provider=\`${s.provider}\``);
    lines.push(`- ${idParts.join(' · ')}`);
    if (s.activity) {
      const actParts = [`state=\`${s.activity.state}\``];
      if (s.activity.since) actParts.push(`since=\`${s.activity.since}\``);
      if (s.activity.focus?.text) actParts.push(`focus=\`${s.activity.focus.text}\``);
      if (s.activity.waiting?.length) actParts.push(`waiting=${s.activity.waiting.length}`);
      lines.push(`- **活动态**: ${actParts.join(' · ')}`);
    }
    if (s.access) {
      const accParts = [`mode=\`${s.access.mode}\``];
      if (s.access.reasonCode) accParts.push(`reasonCode=\`${s.access.reasonCode}\``);
      if (s.access.reason) accParts.push(`reason=\`${s.access.reason}\``);
      lines.push(`- **访问能力**: ${accParts.join(' · ')}`);
    }
    const capParts: string[] = [];
    if (s.canReview !== undefined) capParts.push(`canReview=${s.canReview}`);
    if (s.canFork !== undefined) capParts.push(`canFork=${s.canFork}`);
    if (s.interruptibleTurnId) capParts.push(`interruptibleTurnId=\`${s.interruptibleTurnId}\``);
    if (s.staleApproval) capParts.push('staleApproval=true');
    if (capParts.length) lines.push(`- **控制能力**: ${capParts.join(' · ')}`);
    if (s.replySelection) {
      const selParts = Object.entries(s.replySelection)
        .filter(([, val]) => Boolean(val))
        .map(([k, val]) => `${k}=\`${val}\``);
      if (selParts.length) lines.push(`- **回复配置**: ${selParts.join(' · ')}`);
    }
    if (s.lookupError) lines.push(`- **会话读取异常**: \`${s.lookupError}\``);
  }

  if (bundle.runtimes?.length) {
    lines.push('');
    lines.push('#### 运行时清单');
    for (const rt of bundle.runtimes) {
      const flags = [
        rt.package,
        rt.version ? `v${rt.version}` : undefined,
        rt.degraded ? 'degraded' : undefined,
        rt.warning ? `warning: ${rt.warning}` : undefined,
        rt.failure ? `failure: ${rt.failure}` : undefined,
      ].filter(Boolean);
      lines.push(`- \`${rt.agent}\`${flags.length ? `: ${flags.join(' | ')}` : ''}`);
    }
  }

  if (bundle.plugins?.length) {
    lines.push('');
    lines.push('#### 插件清单');
    for (const plugin of bundle.plugins) {
      const flags = [
        plugin.version ? `v${plugin.version}` : undefined,
        plugin.failure ? `failure: ${plugin.failure}` : undefined,
      ].filter(Boolean);
      lines.push(`- \`${plugin.id}\`${flags.length ? `: ${flags.join(' | ')}` : ''}`);
    }
  }

  if (bundle.upgradeState) {
    const up = bundle.upgradeState;
    lines.push('');
    lines.push(
      `- **升级状态**: \`${up.kind}/${up.phase}\` (${up.fromVersion} -> ${up.targetVersion}, updatedAt=${up.updatedAt})${up.lastError ? ` · lastError=\`${up.lastError}\`` : ''}`,
    );
  }

  const readErrors = (bundle.logSources ?? []).filter((item) => item.status === 'read_error');
  if (readErrors.length > 0) {
    const summary = readErrors
      .map((item) => `${item.source} (${item.errorCode ?? 'READ_ERROR'})`)
      .join(', ');
    lines.push('');
    lines.push(`- **日志读取异常**: \`${summary}\``);
  }

  if (bundle.logs.length > 0) {
    lines.push('');
    lines.push(`#### 聚焦日志切片（共 ${bundle.logs.length} 行，已脱敏）`);
    lines.push('```text');
    for (const entry of bundle.logs) {
      lines.push(`[${entry.source}][${entry.match}] ${entry.line}`);
    }
    lines.push('```');
  } else if (bundle.logsOmittedReason === 'non-admin') {
    lines.push('');
    lines.push('_注：当前为非管理员会话视图，已按多租户边界省略全局 Daemon/Broker 日志。_');
  } else if (bundle.logSources?.length) {
    const summary = bundle.logSources
      .map((item) =>
        item.status === 'read_error'
          ? `${item.source}=read_error(${item.errorCode ?? 'READ_ERROR'})`
          : `${item.source}=${item.status}`,
      )
      .join(', ');
    lines.push('');
    lines.push(`_日志采集状态：${summary}（无匹配或告警日志行）。_`);
  }

  return lines.join('\n');
}
