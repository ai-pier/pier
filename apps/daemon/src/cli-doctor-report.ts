import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Command } from 'commander';
import { PierClientError } from '@ai-pier/sdk';
import { buildDiagnosticBundle, formatDiagnosticMarkdown } from './diagnostic-bundle.ts';
import type { DiagnosticBundleResponse } from './server/diagnostic-bundle-routes.ts';
import { readUpgrade } from './upgrade-state.ts';
import type { CliContext } from './cli.ts';

export interface DoctorReportOptions {
  session?: string;
  requestId?: string;
  out?: string;
  json?: boolean;
}

function safeReadUpgrade(stateDir: string) {
  try {
    return readUpgrade(stateDir);
  } catch {
    return undefined;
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
    const reason = error instanceof Error ? error.message : String(error);
    const bundle = await buildDiagnosticBundle({
      stateDir: cli.config.state,
      sessionId,
      requestId,
      scope: 'admin',
      includeLogs: true,
      daemonInfo: {
        version: cli.cliVersion,
        role: 'hub',
        online: false,
        daemonReachable: false,
        daemonError: reason,
      },
      upgradeState: safeReadUpgrade(cli.config.state),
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
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  chmodSync(target, 0o600);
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
