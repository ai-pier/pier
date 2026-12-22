import type { Command } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { TerminalClient } from './client.ts';
import { terminalLimits } from './model.ts';

function parseBoundedInt(raw: string, flagName: string, min: number, max: number): number {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new PierPluginCliError(
      'invalid_argument',
      `参数 ${flagName} 必须是 ${min} 到 ${max} 之间的整数，收到：${raw}`,
      { exitCode: 2, recoverable: true },
    );
  }
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new PierPluginCliError(
      'invalid_argument',
      `参数 ${flagName} 必须是 ${min} 到 ${max} 之间的整数，收到：${raw}`,
      { exitCode: 2, recoverable: true },
    );
  }
  return value;
}

export function registerCli(ctx: PierPluginCliContext) {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new TerminalClient(ctx.client() as PierClient);

  const terminalCommand = program
    .command('terminal')
    .description('管理 AI Pier 跨设备远端交互式终端会话');

  terminalCommand
    .command('devices')
    .description('列出可用于启动远端终端的在线设备与插件能力')
    .option('--json', '输出结构化 JSON')
    .action(async () => {
      const devices = await client().listDevices();
      output({ devices });
    });

  terminalCommand
    .command('shells')
    .description('查询指定设备可用的交互式 Shell 列表')
    .option('--device <deviceId>', '目标设备 ID（默认本机）')
    .option('--json', '输出结构化 JSON')
    .action(async (opts: { device?: string }) => {
      output(await client().listShells({ ...(opts.device && { deviceId: opts.device }) }));
    });

  terminalCommand
    .command('list')
    .description('列出当前用户可见的交互式终端会话')
    .option('--device <deviceId>', '按设备 ID 筛选')
    .option('--session <sessionId>', '按绑定的 Pier 会话 ID 筛选')
    .option('--running-only', '仅列出仍在运行中的终端会话')
    .option('--json', '输出结构化 JSON')
    .action(async (opts: { device?: string; session?: string; runningOnly?: boolean }) => {
      const terminals = await client().listSessions({
        ...(opts.device && { deviceId: opts.device }),
        ...(opts.session && { sessionId: opts.session }),
        ...(opts.runningOnly && { includeExited: false }),
      });
      output({ terminals });
    });

  terminalCommand
    .command('open')
    .description('打开或复用本机/远端设备的交互式终端会话（POST /api/plugins/terminal/sessions）')
    .option('--cwd <dir>', '初始工作目录')
    .option('--device <deviceId>', '目标设备 ID（默认本机 Hub）')
    .option('--shell <shell>', '指定交互式 Shell 路径')
    .option('--session <sessionId>', '绑定到指定 Pier 会话 ID')
    .option(
      '--cols <n>',
      `终端列数（${terminalLimits.minCols}-${terminalLimits.maxCols}，默认 ${terminalLimits.defaultCols}）`,
    )
    .option(
      '--rows <n>',
      `终端行数（${terminalLimits.minRows}-${terminalLimits.maxRows}，默认 ${terminalLimits.defaultRows}）`,
    )
    .option('--title <title>', '终端标题')
    .option('--reuse', '优先复用匹配的运行中终端会话')
    .option('--no-reuse', '强制新建独立终端会话')
    .option('--json', '输出结构化 JSON')
    .action(
      async (opts: {
        cwd?: string;
        device?: string;
        shell?: string;
        session?: string;
        cols?: string;
        rows?: string;
        title?: string;
        reuse?: boolean;
      }) => {
        const cols = opts.cols
          ? parseBoundedInt(opts.cols, '--cols', terminalLimits.minCols, terminalLimits.maxCols)
          : undefined;
        const rows = opts.rows
          ? parseBoundedInt(opts.rows, '--rows', terminalLimits.minRows, terminalLimits.maxRows)
          : undefined;
        output(
          await client().createSession({
            ...(opts.cwd && { cwd: opts.cwd }),
            ...(opts.device && { deviceId: opts.device }),
            ...(opts.shell && { shell: opts.shell }),
            ...(opts.session && { sessionId: opts.session }),
            ...(cols !== undefined && { cols }),
            ...(rows !== undefined && { rows }),
            ...(opts.title && { title: opts.title }),
            ...(opts.reuse !== undefined && { reuse: opts.reuse }),
          }),
        );
      },
    );

  terminalCommand
    .command('show <termId>')
    .description(
      '查看指定交互式终端会话的最新状态与元信息（GET /api/plugins/terminal/sessions/:termId）',
    )
    .option('--json', '输出结构化 JSON')
    .action(async (termId: string) => {
      const terminal = await client().getSession(termId);
      output({ terminal });
    });

  terminalCommand
    .command('send <termId> <text>')
    .description(
      '向运行中的终端会话写入输入文本（POST /api/plugins/terminal/sessions/:termId/input）',
    )
    .option('--newline', '在输入文本末尾自动附加换行符')
    .option('--json', '输出结构化 JSON')
    .action(async (termId: string, text: string, opts: { newline?: boolean }) => {
      const data = opts.newline ? `${text}\n` : text;
      if (!data) {
        throw new PierPluginCliError('invalid_argument', '输入文本不能为空。', {
          exitCode: 2,
          recoverable: true,
        });
      }
      output(await client().sendInput(termId, data));
    });

  terminalCommand
    .command('resize <termId>')
    .description(
      '调整终端会话的 PTY 窗口尺寸（POST /api/plugins/terminal/sessions/:termId/resize）',
    )
    .requiredOption('--cols <n>', `目标列数（${terminalLimits.minCols}-${terminalLimits.maxCols}）`)
    .requiredOption('--rows <n>', `目标行数（${terminalLimits.minRows}-${terminalLimits.maxRows}）`)
    .option('--json', '输出结构化 JSON')
    .action(async (termId: string, opts: { cols: string; rows: string }) => {
      const cols = parseBoundedInt(
        opts.cols,
        '--cols',
        terminalLimits.minCols,
        terminalLimits.maxCols,
      );
      const rows = parseBoundedInt(
        opts.rows,
        '--rows',
        terminalLimits.minRows,
        terminalLimits.maxRows,
      );
      output(await client().resize(termId, cols, rows));
    });

  terminalCommand
    .command('close <termId>')
    .description('关闭并彻底回收指定交互式终端会话及其子进程')
    .option('--json', '输出结构化 JSON')
    .action(async (termId: string) => {
      output(await client().closeSession(termId));
    });
}
