import { randomUUID } from 'node:crypto';
import { type Command, InvalidArgumentError, Option } from 'commander';
import { pierMcpAccessModes, providerIdPattern, type PierMcpAccess } from '@ai-pier/core';
import { coldStartLocales, type ColdStartLocale } from './cold-start.ts';
import type { MattersClient } from './client.ts';
import { parseCallbackBatchWindowMs } from './cli-context-packs.ts';
import {
  defaultMaxRoundsHint,
  parseCliStallEscalationAlerts,
  parseCliStallTimeout,
  parseMaxAutoRounds,
} from './cli-delegations.ts';
import {
  matterDefaultPermissionModes,
  matterMemoryKeyPattern,
  type MatterDefaultPermissionMode,
  type MatterPolicyInput,
} from './model.ts';
import { localizeText } from './starter-templates.ts';

export function registerStarterTemplatesCli(
  matterCommand: Command,
  client: () => MattersClient,
  output: (data: unknown) => void,
) {
  matterCommand
    .command('templates')
    .description('列出当前生效的事项起手模板（含外部扩展覆写）')
    .addOption(
      new Option('--locale <locale>', '预览文案语言（zh 或 en）')
        .choices([...coldStartLocales])
        .default('zh'),
    )
    .option('--json', '输出结构化 JSON', false)
    .action(async (opts: { locale: ColdStartLocale; json?: boolean }) => {
      const templates = await client().listTemplates();
      if (opts.json) {
        output({ templates });
        return;
      }
      if (templates.length === 0) {
        console.log(
          opts.locale === 'en' ? 'No starter templates available.' : '暂无可用起手模板。',
        );
        return;
      }
      for (const tpl of templates) {
        const title = localizeText(tpl.title, opts.locale);
        const audience = localizeText(tpl.audience, opts.locale);
        const subtitle = localizeText(tpl.subtitle, opts.locale);
        const plugins = tpl.recommendedPlugins.length
          ? ` | ${opts.locale === 'en' ? 'plugins' : '可选插件'}: ${tpl.recommendedPlugins.join(', ')}`
          : '';
        console.log(
          `${tpl.id} | ${title} (${audience}) — ${subtitle} [${opts.locale === 'en' ? 'memories' : '记忆'}: ${tpl.memorySkeletons.length}${plugins}]`,
        );
      }
    });

  matterCommand
    .command('start <title>')
    .description(
      '一步自举新建事项：可选套用起手模板、原地升格已有会话为主控或直启新主控，并写入共享记忆',
    )
    .option('--template <id>', '套用起手模板 ID（运行 pier matter templates 查看可用模板）')
    .addOption(
      new Option('--locale <locale>', '模板与冷启动文案语言（zh 或 en）').choices([
        ...coldStartLocales,
      ]),
    )
    .option('--summary <text>', '事项背景与目标说明')
    .option('--parent <matterId>', '上级事项 ID（支持多级嵌套）')
    .addOption(
      new Option('--session <sessionId>', '原地升格已有会话为新事项主控（collaborate）').conflicts([
        'prompt',
        'coldStart',
      ]),
    )
    .addOption(
      new Option('--prompt <text>', '一步启动全新主控会话的首条目标/指令').conflicts('session'),
    )
    .addOption(
      new Option(
        '--cold-start',
        '自动以主控冷启动模式开工（先摸底目录/线索再确认偏好），无需手写 --prompt',
      ).conflicts('session'),
    )
    .option('--agent <agent>', '配合 --prompt / --cold-start / --template 指定目标运行时')
    .option('--cwd <dir>', '配合 --prompt / --cold-start / --template 指定工作目录（默认当前目录）')
    .option('--device <deviceId>', '配合 --prompt / --cold-start / --template 指定目标设备')
    .option(
      '--permission-mode <mode>',
      '权限模式（显式指定时覆盖模板默认值；启动新主控时同步透传给主控）',
    )
    .option('--provider <id>', '配合 --prompt / --cold-start / --template 指定模型通道')
    .option('--model <model>', '配合 --prompt / --cold-start / --template 指定模型')
    .option('--effort <effort>', '配合 --prompt / --cold-start / --template 指定思考深度')
    .addOption(
      new Option(
        '--mcp <mode>',
        '配合 --prompt / --cold-start / --template 指定 Pier MCP 模式（省略时按能力自动启用）',
      ).choices([...pierMcpAccessModes]),
    )
    .option('--memory <text>', '一步写入新事项初始共享记忆正文')
    .option('--memory-key <slug>', '初始共享记忆主题键（默认 context，配合 --memory）')
    .option('--memory-title <title>', '初始共享记忆标题（配合 --memory）')
    .option('--max-auto-rounds <n>', defaultMaxRoundsHint, parseMaxAutoRounds)
    .option(
      '--callback-batch-window <ms>',
      '并行回调短窗合批毫秒数（0-60000，默认 0）',
      parseCallbackBatchWindowMs,
    )
    .option(
      '--stall-timeout <ms|duration>',
      '事项默认子任务无进展卡死巡检超时（如 10m、20m、600000、off/0）',
      parseCliStallTimeout,
    )
    .option(
      '--stall-escalation-alerts <n>',
      '无进展连续告警多少次后自动升级人工待介入（0-10，默认 2）',
      parseCliStallEscalationAlerts,
    )
    .option('--no-auto-wake', '关闭子会话完成自动唤醒主控会话')
    .option('--request-id <uuid>', '幂等操作标识（配合启动新主控）')
    .action(
      async (
        title: string,
        opts: {
          template?: string;
          locale?: ColdStartLocale;
          summary?: string;
          parent?: string;
          session?: string;
          prompt?: string;
          coldStart?: boolean;
          agent?: string;
          cwd?: string;
          device?: string;
          permissionMode?: string;
          provider?: string;
          model?: string;
          effort?: string;
          mcp?: PierMcpAccess;
          memory?: string;
          memoryKey?: string;
          memoryTitle?: string;
          maxAutoRounds?: number;
          callbackBatchWindow?: number;
          stallTimeout?: number;
          stallEscalationAlerts?: number;
          autoWake?: boolean;
          requestId?: string;
        },
      ) => {
        if (opts.provider && !providerIdPattern.test(opts.provider)) {
          throw new InvalidArgumentError('无效的通道 ID');
        }
        if ((opts.memoryKey || opts.memoryTitle) && opts.memory === undefined) {
          throw new InvalidArgumentError('--memory-key / --memory-title 需要配合 --memory 使用');
        }
        const memoryKey = opts.memoryKey?.trim().toLowerCase();
        if (memoryKey && !matterMemoryKeyPattern.test(memoryKey)) {
          throw new InvalidArgumentError(
            '记忆键仅支持小写字母、数字、点、横线或下划线（1-64 字符）',
          );
        }
        const trimmedPrompt = opts.prompt?.trim();
        const templateId = opts.template?.trim() || undefined;
        const shouldLaunch =
          opts.prompt !== undefined ||
          Boolean(opts.coldStart) ||
          Boolean(templateId && !opts.session);
        const policy: MatterPolicyInput = {
          ...(opts.maxAutoRounds !== undefined && { defaultMaxAutoRounds: opts.maxAutoRounds }),
          ...(opts.callbackBatchWindow !== undefined && {
            callbackBatchWindowMs: opts.callbackBatchWindow,
          }),
          ...(opts.stallTimeout !== undefined && {
            defaultStallTimeoutMs: opts.stallTimeout,
          }),
          ...(opts.stallEscalationAlerts !== undefined && {
            stallEscalationAlerts: opts.stallEscalationAlerts,
          }),
          ...(opts.autoWake === false && { autoWakeSupervisors: false }),
        };
        if (opts.permissionMode) {
          const isMatterTier = matterDefaultPermissionModes.includes(
            opts.permissionMode as MatterDefaultPermissionMode,
          );
          if (!shouldLaunch && !isMatterTier) {
            throw new InvalidArgumentError(
              `未启动新主控时 --permission-mode 仅支持：${matterDefaultPermissionModes.join(', ')}`,
            );
          }
          if (isMatterTier) {
            policy.defaultPermissionMode = opts.permissionMode as MatterDefaultPermissionMode;
          }
        }
        const requestId = shouldLaunch ? (opts.requestId ?? randomUUID()) : opts.requestId;
        if (shouldLaunch && requestId) {
          console.error('operationId=' + requestId);
        }
        output(
          await client().bootstrapMatter({
            title,
            ...(templateId && { templateId }),
            ...(opts.locale && { locale: opts.locale }),
            ...(opts.summary !== undefined && { summary: opts.summary }),
            ...(opts.parent && { parentId: opts.parent }),
            ...(Object.keys(policy).length > 0 && { policy }),
            ...(opts.session && { coordinatorSessionId: opts.session }),
            ...(shouldLaunch && {
              ...(trimmedPrompt
                ? { prompt: opts.prompt }
                : opts.prompt !== undefined && !opts.coldStart && !templateId
                  ? { prompt: opts.prompt }
                  : { launchCoordinator: true }),
              cwd: opts.cwd ?? process.cwd(),
              ...(opts.agent && { agent: opts.agent }),
              ...(opts.device && { deviceId: opts.device }),
              ...(opts.permissionMode && { permissionMode: opts.permissionMode }),
              ...(opts.provider && { provider: opts.provider }),
              ...(opts.model && { model: opts.model }),
              ...(opts.effort && { effort: opts.effort }),
              ...(opts.mcp && { pierMcp: opts.mcp }),
              ...(requestId && { requestId }),
            }),
            ...(opts.memory !== undefined && {
              initialMemory: {
                key: memoryKey ?? 'context',
                ...(opts.memoryTitle && { title: opts.memoryTitle }),
                content: opts.memory,
                updatedBy: opts.session || 'cli',
              },
            }),
          }),
        );
      },
    );
}
