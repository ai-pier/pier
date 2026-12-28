import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Command } from 'commander';
import { PierClientError } from '@ai-pier/sdk';
import { isLocalDaemonReachable, readLiveDaemonPid } from './daemon-probe.ts';
import type { DiagnosticBundleResponse } from './server/diagnostic-bundle-routes.ts';
import { doctorHasBlockingFailure } from './doctor-health.ts';
import type { PluginLoadFailure } from './plugins.ts';
import type { RuntimeLoadFailure } from './runtime-load.ts';
import type { CliContext } from './cli.ts';
import { reportOfflineMaintenance } from './cli-workspace.ts';

export interface DoctorReportOptions {
  session?: string;
  requestId?: string;
  out?: string;
  json?: boolean;
}

const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ENOENT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
  'ETIMEDOUT',
]);

async function safeReadUpgrade(stateDir: string) {
  try {
    const { readUpgrade } = await import('./upgrade-state.ts');
    return readUpgrade(stateDir);
  } catch {
    return undefined;
  }
}

function errorCodeChain(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const record = current as { code?: unknown; cause?: unknown };
    if (typeof record.code === 'string' && record.code) return record.code;
    current = record.cause;
  }
  return undefined;
}

function isConnectionUnreachableError(error: unknown): boolean {
  if (error instanceof PierClientError) return false;
  if (error instanceof SyntaxError) return false;
  const code = errorCodeChain(error);
  if (code && UNREACHABLE_CODES.has(code)) return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /\b(?:ECONNREFUSED|ENOTFOUND|fetch failed|failed to fetch|unable to connect)\b/i.test(
    message,
  );
}

function hasLiveLocalDaemon(stateDir: string): boolean {
  try {
    return readLiveDaemonPid(stateDir) !== undefined;
  } catch {
    return false;
  }
}

export async function collectDoctorReport(
  cli: Pick<CliContext, 'client' | 'config' | 'cliVersion'>,
  options: Pick<DoctorReportOptions, 'session' | 'requestId'>,
): Promise<DiagnosticBundleResponse> {
  const sessionId = options.session?.trim() || undefined;
  const requestId = options.requestId?.trim() || undefined;
  const payload = {
    ...(sessionId && { sessionId }),
    ...(requestId && { requestId }),
  };

  try {
    const local = cli.client();
    return await local.requestJson<DiagnosticBundleResponse>('/api/system/diagnostics/bundle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    if (error instanceof PierClientError && error.status >= 400 && error.status < 500) {
      throw error;
    }

    const isHttpFailure = error instanceof PierClientError;
    const isParseFailure = error instanceof SyntaxError;
    let daemonReachable: boolean;
    let daemonError: string | undefined;
    let daemonHttpError: string | undefined;

    if (isHttpFailure) {
      daemonReachable = true;
      daemonHttpError = `HTTP ${error.status} (${error.code})${error.requestId ? ` [requestId=${error.requestId}]` : ''}: ${error.message}`;
    } else if (isParseFailure) {
      daemonReachable = true;
      daemonHttpError = `Response parse error: ${error.message}`;
    } else if (isConnectionUnreachableError(error) || !hasLiveLocalDaemon(cli.config.state)) {
      const probeReachable = await isLocalDaemonReachable(cli.config.port).catch(() => false);
      if (probeReachable) {
        daemonReachable = true;
        daemonHttpError = error instanceof Error ? error.message : String(error);
      } else {
        daemonReachable = false;
        daemonError = error instanceof Error ? error.message : String(error);
      }
    } else {
      daemonReachable = await isLocalDaemonReachable(cli.config.port).catch(() => false);
      const reason = error instanceof Error ? error.message : String(error);
      if (daemonReachable) daemonHttpError = reason;
      else daemonError = reason;
    }

    const [{ buildDiagnosticBundle, formatDiagnosticMarkdown }, upgradeState] = await Promise.all([
      import('./diagnostic-bundle.ts'),
      safeReadUpgrade(cli.config.state),
    ]);
    const bundle = await buildDiagnosticBundle({
      stateDir: cli.config.state,
      sessionId,
      requestId,
      scope: 'admin',
      includeLogs: true,
      daemonInfo: {
        version: cli.cliVersion,
        role: 'hub',
        online: daemonReachable,
        daemonReachable,
        ...(daemonError && { daemonError }),
        ...(daemonHttpError && { daemonHttpError }),
      },
      upgradeState,
    });
    return {
      bundle,
      markdown: formatDiagnosticMarkdown(bundle),
      generatedAt: bundle.generatedAt,
      redacted: true,
    };
  }
}

export function writeDiagnosticBundleFile(
  outPath: string,
  report: DiagnosticBundleResponse,
): string {
  const target = resolve(outPath);
  try {
    if (lstatSync(target).isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink path: ${target}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  mkdirSync(dirname(target), { recursive: true });
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | noFollow;
  const fd = openSync(target, flags, 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, JSON.stringify(report, null, 2) + '\n', 'utf8');
  } finally {
    closeSync(fd);
  }
  return target;
}

export async function runDoctorReport(
  cli: Pick<CliContext, 'client' | 'config' | 'cliVersion' | 'output'>,
  options: DoctorReportOptions,
): Promise<DiagnosticBundleResponse> {
  const report = await collectDoctorReport(cli, options);
  if (options.out) {
    const writtenPath = writeDiagnosticBundleFile(options.out, report);
    if (options.json) {
      cli.output({
        out: writtenPath,
        generatedAt: report.generatedAt,
        redacted: report.redacted,
      });
    } else {
      console.log(`已导出脱敏诊断包：${writtenPath}（权限 0600，不含对话正文与密钥）`);
    }
    return report;
  }
  if (options.json) {
    cli.output(report);
  } else {
    console.log(report.markdown);
  }
  return report;
}

export function registerDoctorReportSubcommand(doctorCmd: Command, cli: CliContext) {
  doctorCmd
    .command('report')
    .description('导出脱敏排查线索（Markdown 摘要或 0600 权限 .json 诊断包），不含对话正文')
    .option('--session <id>', '聚焦指定会话的运行态元数据与日志')
    .option('--request-id <id>', '精准匹配指定 requestId 相关日志')
    .option('--out <file>', '将脱敏诊断包写出到指定 .json 文件（权限 0600）')
    .option('--json', '以 JSON 格式输出脱敏诊断包')
    .action(async (opts: DoctorReportOptions, command: Command) => {
      const merged =
        typeof command.optsWithGlobals === 'function'
          ? { ...(command.optsWithGlobals() as DoctorReportOptions), ...opts }
          : opts;
      await runDoctorReport(cli, merged);
    });
}

export function registerDoctorCommand(cli: CliContext) {
  const { program, config, base, client, output } = cli;
  const doctorCmd = program
    .command('doctor')
    .enablePositionalOptions()
    .description('检查连接和来源发现，不输出对话内容')
    .option('--report', '输出脱敏排查线索摘要（等价于 `pier doctor report`）')
    .option('--session <id>', '配合 --report 聚焦指定会话元数据与日志')
    .option('--request-id <id>', '配合 --report 精准匹配指定 requestId 相关日志')
    .option('--out <file>', '配合 --report 将脱敏诊断包写出到指定 .json 文件（权限 0600）')
    .option('--json', '配合 --report 以 JSON 格式输出脱敏诊断包')
    .action(
      async (opts: {
        report?: boolean;
        session?: string;
        requestId?: string;
        out?: string;
        json?: boolean;
      }) => {
        if (opts.report) {
          await runDoctorReport(cli, opts);
          return;
        }
        if (await reportOfflineMaintenance(cli)) return;
        const local = client();
        const [workspace, list, runtimes, pluginDiagnostics, runtimeDiagnostics, runtimeBroker] =
          await Promise.all([
            local.devices(),
            local.list(),
            local.runtimes(),
            local
              .requestJson<{
                loaded: string[];
                failures: PluginLoadFailure[];
              }>('/api/plugins/diagnostics')
              .catch(() => undefined),
            local
              .requestJson<{ runtimeFailures: RuntimeLoadFailure[] }>('/api/doctor')
              .catch(() => undefined),
            local.runtimeBrokerStatus().catch(() => undefined),
          ]);
        const pluginIssues = pluginDiagnostics?.failures ?? [];
        const runtimeFailures = runtimeDiagnostics?.runtimeFailures ?? [];
        const { readUpgrade } = await import('./upgrade-state.ts');
        const brokerHint = runtimeBroker?.pendingUpgrade
          ? '运行时托管进程存在待生效更新且被活跃会话阻塞，可等待会话结束后自动重载，或在确认安全后执行: pier runtime stop --force'
          : runtimeBroker?.reloadRecommended
            ? '运行时托管进程存在待生效更新且当前空闲，可执行: pier runtime stop 立即重载'
            : undefined;
        output({
          url: base,
          upgrade: readUpgrade(config.state),
          maintenance: workspace.maintenance,
          ...(workspace.hub && { hub: workspace.hub }),
          ...(workspace.uplinks?.length && { uplinks: workspace.uplinks }),
          devices: workspace.devices,
          runtimes,
          ...(runtimeBroker &&
            (runtimeBroker.hosted || runtimeBroker.running) && { runtimeBroker }),
          projects: config.roots,
          counts: Object.fromEntries(
            runtimes.map(({ id }) => [id, list.sessions.filter((s) => s.agent === id).length]),
          ),
          issues: list.issues,
          pluginIssues,
          runtimeFailures,
          ...(brokerHint && { runtimeBrokerHint: brokerHint }),
          ...(runtimes.length === 0 &&
            runtimeFailures.length === 0 && {
              hint: '尚未配置运行时扩展，可执行: pier runtime add codex claude agy-app（然后重启服务）',
            }),
        });
        if (doctorHasBlockingFailure(list.issues, pluginIssues, runtimeFailures)) {
          process.exitCode = 1;
        }
      },
    );
  registerDoctorReportSubcommand(doctorCmd, cli);
  return doctorCmd;
}
