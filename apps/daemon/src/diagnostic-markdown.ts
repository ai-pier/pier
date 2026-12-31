import type { DiagnosticBundle } from './diagnostic-bundle.ts';

export const MAX_DIAGNOSTIC_PROMPT_PREFIX_CHARS = 64;

const DEFAULT_DIAGNOSTIC_PROMPT_LEAD =
  '请根据以下 AI Pier 自动采集的脱敏诊断线索，帮我定位根因并给出可直接执行的修复方案（如可自助修复请直接处理）：';

/**
 * Normalize an optional user-configured prompt prefix (e.g. a slash command in
 * workspace settings) into a clean single-line token capped at 64 chars.
 */
export function normalizeDiagnosticPromptPrefix(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, MAX_DIAGNOSTIC_PROMPT_PREFIX_CHARS).trim() || undefined;
}

export interface FormatDiagnosticMarkdownOptions {
  promptPrefix?: string;
}

export function formatDiagnosticMarkdown(
  bundle: DiagnosticBundle,
  options?: FormatDiagnosticMarkdownOptions,
): string {
  const lines: string[] = [];
  const env = bundle.environment;
  const prefix = normalizeDiagnosticPromptPrefix(options?.promptPrefix);
  lines.push(
    prefix ? `${prefix} ${DEFAULT_DIAGNOSTIC_PROMPT_LEAD}` : DEFAULT_DIAGNOSTIC_PROMPT_LEAD,
  );
  lines.push('');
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
  if (env.hubLastError) {
    const errParts = [`code=\`${env.hubLastError.code}\``, env.hubLastError.message];
    if (env.hubLastError.httpStatus !== undefined) {
      errParts.push(`httpStatus=${env.hubLastError.httpStatus}`);
    }
    if (env.hubLastError.hint) {
      errParts.push(`建议: ${env.hubLastError.hint}`);
    }
    lines.push(`- **中心连接异常**: ${errParts.join(' · ')}`);
  }
  if (env.uplinkErrors?.length) {
    for (const up of env.uplinkErrors) {
      const label = up.name ? `${up.name} (${up.origin})` : up.origin;
      const parts = [
        `code=\`${up.lastError.code}\``,
        up.lastError.message,
        ...(up.lastError.hint ? [`建议: ${up.lastError.hint}`] : []),
      ];
      lines.push(`- **上行通道连接异常 [${label}]**: ${parts.join(' · ')}`);
    }
  }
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
      if (s.activity.transientNotice) {
        const tn = s.activity.transientNotice;
        const attemptSuffix = tn.attempt ? `(#${tn.attempt})` : '';
        actParts.push(`transientNotice=\`${tn.kind}${attemptSuffix}: ${tn.message}\``);
      }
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

  if (bundle.runtimeBroker) {
    const rb = bundle.runtimeBroker;
    const versionPart =
      rb.brokerVersion && rb.hostVersion
        ? `broker=\`${rb.brokerVersion}\` vs host=\`${rb.hostVersion}\`${rb.brokerVersion !== rb.hostVersion ? ' (mismatch)' : ''}`
        : rb.brokerVersion
          ? `broker=\`${rb.brokerVersion}\``
          : rb.hostVersion
            ? `host=\`${rb.hostVersion}\``
            : undefined;
    const rbParts = [
      `hosted=${rb.hosted ? 'yes' : 'no'}`,
      `running=${rb.running ? 'yes' : 'no'}`,
      versionPart,
      `pendingUpgrade=${rb.pendingUpgrade}`,
      `blockingSessions=${rb.blockingSessionCount}`,
      ...(rb.blockingRuntimes?.length ? [`blockingRuntimes=${rb.blockingRuntimes.join(',')}`] : []),
      ...(rb.error ? [`error=\`${rb.error}\``] : []),
    ].filter(Boolean);
    lines.push('');
    lines.push(`- **Runtime Broker**: ${rbParts.join(' · ')}`);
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
