import { Option, type Command } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { NotifyClient } from './client.ts';
import {
  feishuConfigPatchSchema,
  feishuDomainValues,
  notifyCategories,
  notifyPreferencesPatchSchema,
  type FeishuConfigPatch,
  type FeishuDomain,
  type NotifyCategory,
  type NotifyPreferencesPatch,
} from './model.ts';

function parseBoolFlag(raw: string, flagName: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') {
    return false;
  }
  throw new PierPluginCliError(
    'invalid_argument',
    `参数 ${flagName} 必须是布尔值（true/false），收到：${raw}`,
    { exitCode: 2, recoverable: true },
  );
}

function parseEventsCsv(raw: string): NonNullable<NotifyPreferencesPatch['categories']> {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    throw new PierPluginCliError(
      'invalid_argument',
      `--events 不能为空，可选值：${notifyCategories.join(', ')}、all 或 none。`,
      { exitCode: 2, recoverable: true },
    );
  }
  if (trimmed === 'all') {
    return { approval: true, question: true, escalation: true, turn_terminal: true };
  }
  if (trimmed === 'none') {
    return { approval: false, question: false, escalation: false, turn_terminal: false };
  }
  const tokens = trimmed.split(',').map((part) => part.trim());
  const allowed = new Set<string>(notifyCategories);
  const selected = new Set<NotifyCategory>();
  for (const token of tokens) {
    if (!token || !allowed.has(token)) {
      throw new PierPluginCliError(
        'invalid_argument',
        `--events 包含不支持的事件类型 "${token || raw}"，可选值：${notifyCategories.join(', ')}、all 或 none。`,
        { exitCode: 2, recoverable: true },
      );
    }
    selected.add(token as NotifyCategory);
  }
  return {
    approval: selected.has('approval'),
    question: selected.has('question'),
    escalation: selected.has('escalation'),
    turn_terminal: selected.has('turn_terminal'),
  };
}

interface NotifyConfigSetOptions {
  enabled?: string;
  events?: string;
  approval?: string;
  question?: string;
  escalation?: string;
  turnTerminal?: string;
  webPushEnabled?: string;
  feishuEnabled?: string;
  feishuAppId?: string;
  feishuAppSecretStdin?: boolean;
  feishuDomain?: FeishuDomain;
  feishuDefaultTarget?: string;
  clearFeishuDefaultTarget?: boolean;
}

interface NotifyBindingSetOptions {
  appId?: string;
  appSecretStdin?: boolean;
  domain?: FeishuDomain;
  defaultTarget?: string;
  clearDefaultTarget?: boolean;
}

async function readSecretFromStdin(flagName: string): Promise<string> {
  if (process.stdin.isTTY) {
    throw new PierPluginCliError(
      'invalid_argument',
      `使用 ${flagName} 时请通过标准输入管道传入密钥（切勿通过命令行参数传递明文密钥）。`,
      { exitCode: 2, recoverable: true },
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function buildFeishuPatch(input: {
  appId?: string;
  appSecretStdin?: boolean;
  domain?: FeishuDomain;
  defaultTarget?: string;
  clearDefaultTarget?: boolean;
  flagNames: {
    appId: string;
    appSecretStdin: string;
    defaultTarget: string;
    clearDefaultTarget: string;
  };
}): Promise<FeishuConfigPatch> {
  if (input.defaultTarget !== undefined && input.clearDefaultTarget) {
    throw new PierPluginCliError(
      'invalid_argument',
      `${input.flagNames.defaultTarget} 与 ${input.flagNames.clearDefaultTarget} 不能同时指定。`,
      { exitCode: 2, recoverable: true },
    );
  }

  const patch: FeishuConfigPatch = {};
  if (input.appId !== undefined) {
    const appId = input.appId.trim();
    if (!appId) {
      throw new PierPluginCliError('invalid_argument', `${input.flagNames.appId} 不能为空。`, {
        exitCode: 2,
        recoverable: true,
      });
    }
    patch.appId = appId;
  }
  if (input.appSecretStdin) {
    const secret = await readSecretFromStdin(input.flagNames.appSecretStdin);
    if (!secret) {
      throw new PierPluginCliError(
        'invalid_argument',
        `${input.flagNames.appSecretStdin} 未从标准输入读取到有效密钥。`,
        { exitCode: 2, recoverable: true },
      );
    }
    patch.appSecret = secret;
  }
  if (input.domain !== undefined) {
    patch.domain = input.domain;
  }
  if (input.clearDefaultTarget) {
    patch.defaultTarget = null;
  } else if (input.defaultTarget !== undefined) {
    let parsedTarget: unknown;
    try {
      parsedTarget = JSON.parse(input.defaultTarget);
    } catch {
      throw new PierPluginCliError(
        'invalid_argument',
        `${input.flagNames.defaultTarget} 必须是合法的 JSON 字符串。`,
        { exitCode: 2, recoverable: true },
      );
    }
    patch.defaultTarget = parsedTarget as FeishuConfigPatch['defaultTarget'];
  }

  if (Object.keys(patch).length > 0) {
    const checked = feishuConfigPatchSchema.safeParse(patch);
    if (!checked.success) {
      throw new PierPluginCliError(
        'invalid_argument',
        '飞书配置参数校验失败（请检查 App ID / 区域 / 默认派单目标格式）。',
        { exitCode: 2, recoverable: true },
      );
    }
  }
  return patch;
}

export function registerCli(ctx: PierPluginCliContext) {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new NotifyClient(ctx.client() as PierClient);

  const notifyCommand = program
    .command('notify')
    .description('管理 AI Pier 主动触达通知通道（Web Push 与飞书长连接）');

  notifyCommand
    .command('status')
    .description('查看当前用户的通知偏好、Web Push 订阅与飞书绑定状态')
    .option('--json', '输出结构化 JSON')
    .action(async () => {
      output(await client().status());
    });

  const configCommand = notifyCommand
    .command('config')
    .description('查看或更新通知偏好与飞书应用/默认派单配置（全程脱敏，不回显密钥）');

  configCommand
    .command('get')
    .description('读取当前用户的通知偏好、在线 Web Push 订阅摘要与脱敏后的飞书绑定状态')
    .option('--json', '输出结构化 JSON')
    .action(async () => {
      const api = client();
      const [prefRes, feishu, subRes] = await Promise.all([
        api.getPreferences(),
        api.getFeishuBinding(),
        api.listSubscriptions(),
      ]);
      output({
        workspaceRole: prefRes.status.workspaceRole,
        activeOnThisHost: prefRes.status.activeOnThisHost,
        preferences: prefRes.preferences,
        activeChannelCount: prefRes.status.activeChannelCount,
        activeChannels: prefRes.status.activeChannels,
        ...(prefRes.status.silentGapWarning && {
          silentGapWarning: prefRes.status.silentGapWarning,
        }),
        webPush: {
          ...prefRes.status.webPush,
          subscriptions: subRes.subscriptions,
        },
        feishu,
        recentDeliveries: prefRes.status.recentDeliveries,
      });
    });

  configCommand
    .command('set')
    .description('更新通知开关、触发事件类别、通道开关或飞书应用配置（敏感凭据仅写入不回显）')
    .option('--enabled <bool>', '全局开启或关闭主动通知（true|false）')
    .option(
      '--events <csv>',
      `设置启用的事件类型列表（逗号分隔：${notifyCategories.join(',')}，或 all / none）`,
    )
    .option('--approval <bool>', '单独开关原生审批通知（true|false）')
    .option('--question <bool>', '单独开关原生多选题通知（true|false）')
    .option('--escalation <bool>', '单独开关事项升级拍板通知（true|false）')
    .option('--turn-terminal <bool>', '单独开关主控/独立会话完成回复通知（true|false）')
    .option('--web-push-enabled <bool>', '开启或关闭 PWA Web Push 通道（true|false）')
    .option('--feishu-enabled <bool>', '开启或关闭飞书交互卡片通道（true|false）')
    .option('--feishu-app-id <appId>', '设置工作区飞书应用 App ID（仅管理员）')
    .option(
      '--feishu-app-secret-stdin',
      '从标准输入（stdin）读取工作区飞书应用 App Secret（仅管理员，禁止命令行明文传参，只写不回显）',
    )
    .addOption(
      new Option('--feishu-domain <domain>', '设置飞书服务区域（仅管理员）').choices([
        ...feishuDomainValues,
      ]),
    )
    .option(
      '--feishu-default-target <json>',
      '设置飞书私聊默认派单目标 JSON（mode=session 或 mode=matter）',
    )
    .option('--clear-feishu-default-target', '清除飞书私聊默认派单目标')
    .option('--json', '输出结构化 JSON')
    .action(async (opts: NotifyConfigSetOptions) => {
      const prefsPatch: NotifyPreferencesPatch = {};
      if (opts.enabled !== undefined) {
        prefsPatch.enabled = parseBoolFlag(opts.enabled, '--enabled');
      }

      const hasIndividualCategory =
        opts.approval !== undefined ||
        opts.question !== undefined ||
        opts.escalation !== undefined ||
        opts.turnTerminal !== undefined;
      if (opts.events !== undefined && hasIndividualCategory) {
        throw new PierPluginCliError(
          'invalid_argument',
          '--events 不能与单个事件开关（--approval/--question/--escalation/--turn-terminal）同时使用。',
          { exitCode: 2, recoverable: true },
        );
      }
      if (opts.events !== undefined) {
        prefsPatch.categories = parseEventsCsv(opts.events);
      } else if (hasIndividualCategory) {
        prefsPatch.categories = {
          ...(opts.approval !== undefined && {
            approval: parseBoolFlag(opts.approval, '--approval'),
          }),
          ...(opts.question !== undefined && {
            question: parseBoolFlag(opts.question, '--question'),
          }),
          ...(opts.escalation !== undefined && {
            escalation: parseBoolFlag(opts.escalation, '--escalation'),
          }),
          ...(opts.turnTerminal !== undefined && {
            turn_terminal: parseBoolFlag(opts.turnTerminal, '--turn-terminal'),
          }),
        };
      }

      if (opts.webPushEnabled !== undefined || opts.feishuEnabled !== undefined) {
        prefsPatch.channels = {
          ...(opts.webPushEnabled !== undefined && {
            webPush: parseBoolFlag(opts.webPushEnabled, '--web-push-enabled'),
          }),
          ...(opts.feishuEnabled !== undefined && {
            feishu: parseBoolFlag(opts.feishuEnabled, '--feishu-enabled'),
          }),
        };
      }

      const feishuPatch = await buildFeishuPatch({
        appId: opts.feishuAppId,
        appSecretStdin: opts.feishuAppSecretStdin,
        domain: opts.feishuDomain,
        defaultTarget: opts.feishuDefaultTarget,
        clearDefaultTarget: opts.clearFeishuDefaultTarget,
        flagNames: {
          appId: '--feishu-app-id',
          appSecretStdin: '--feishu-app-secret-stdin',
          defaultTarget: '--feishu-default-target',
          clearDefaultTarget: '--clear-feishu-default-target',
        },
      });

      const hasPrefsUpdate = Object.keys(prefsPatch).length > 0;
      const hasFeishuUpdate = Object.keys(feishuPatch).length > 0;
      if (!hasPrefsUpdate && !hasFeishuUpdate) {
        throw new PierPluginCliError(
          'invalid_argument',
          '请至少指定一个配置项，可执行 `pier notify config set --help` 查看可用参数。',
          { exitCode: 2, recoverable: true },
        );
      }

      if (hasPrefsUpdate) {
        const checkedPrefs = notifyPreferencesPatchSchema.safeParse(prefsPatch);
        if (!checkedPrefs.success) {
          throw new PierPluginCliError('invalid_argument', '通知偏好参数校验失败。', {
            exitCode: 2,
            recoverable: true,
          });
        }
      }

      const api = client();
      const updated: string[] = [];
      let preferencesResult: Awaited<ReturnType<NotifyClient['updatePreferences']>> | undefined;
      let feishuResult: Awaited<ReturnType<NotifyClient['updateFeishuBinding']>> | undefined;

      // Atomic pre-check: validate Feishu binding preconditions BEFORE mutating preferences
      // so an invalid/unauthorized Feishu update never leaves preferences half-updated.
      if (
        hasFeishuUpdate &&
        feishuPatch.defaultTarget !== undefined &&
        feishuPatch.defaultTarget !== null
      ) {
        const currentFeishu = await api.getFeishuBinding();
        if (!currentFeishu.binding.bound) {
          throw new PierPluginCliError(
            'feishu_not_bound',
            '尚未绑定飞书账号，无法设置默认派单目标；请先在本地通知设置页亲自生成配对码完成绑定。',
          );
        }
      }

      if (hasFeishuUpdate) {
        feishuResult = await api.updateFeishuBinding(feishuPatch);
        updated.push('feishu');
      }
      if (hasPrefsUpdate) {
        preferencesResult = await api.updatePreferences(prefsPatch);
        updated.push('preferences');
      }

      output({
        updated,
        ...(preferencesResult
          ? { preferences: preferencesResult.preferences, status: preferencesResult.status }
          : {}),
        ...(feishuResult ? { feishu: feishuResult } : {}),
      });
    });

  const bindingCommand = notifyCommand
    .command('binding')
    .description(
      '查看或更新飞书通知渠道应用配置与默认派单目标（GET/PATCH /api/notify/feishu/binding）',
    );

  bindingCommand
    .command('get')
    .description('读取脱敏后的飞书应用连接与当前用户绑定状态（GET /api/notify/feishu/binding）')
    .option('--json', '输出结构化 JSON')
    .action(async () => {
      output(await client().getFeishuBinding());
    });

  bindingCommand
    .command('set')
    .description(
      '更新飞书应用配置或默认派单目标（PATCH /api/notify/feishu/binding，密钥仅写入不回显）',
    )
    .option('--app-id <appId>', '设置工作区飞书应用 App ID（仅管理员）')
    .option(
      '--app-secret-stdin',
      '从标准输入（stdin）读取工作区飞书应用 App Secret（仅管理员，禁止命令行明文传参）',
    )
    .addOption(
      new Option('--domain <domain>', '设置飞书服务区域（仅管理员）').choices([
        ...feishuDomainValues,
      ]),
    )
    .option('--default-target <json>', '设置私聊默认派单目标 JSON（mode=session 或 mode=matter）')
    .option('--clear-default-target', '清除私聊默认派单目标')
    .option('--json', '输出结构化 JSON')
    .action(async (opts: NotifyBindingSetOptions) => {
      const patch = await buildFeishuPatch({
        appId: opts.appId,
        appSecretStdin: opts.appSecretStdin,
        domain: opts.domain,
        defaultTarget: opts.defaultTarget,
        clearDefaultTarget: opts.clearDefaultTarget,
        flagNames: {
          appId: '--app-id',
          appSecretStdin: '--app-secret-stdin',
          defaultTarget: '--default-target',
          clearDefaultTarget: '--clear-default-target',
        },
      });
      if (Object.keys(patch).length === 0) {
        throw new PierPluginCliError(
          'invalid_argument',
          '请至少指定一个配置项，可执行 `pier notify binding set --help` 查看可用参数。',
          { exitCode: 2, recoverable: true },
        );
      }
      const api = client();
      if (patch.defaultTarget !== undefined && patch.defaultTarget !== null) {
        const current = await api.getFeishuBinding();
        if (!current.binding.bound) {
          throw new PierPluginCliError(
            'feishu_not_bound',
            '尚未绑定飞书账号，无法设置默认派单目标；请先在本地通知设置页亲自生成配对码完成绑定。',
          );
        }
      }
      output(await api.updateFeishuBinding(patch));
    });

  notifyCommand
    .command('test')
    .description('向已配置的通知通道发送测试消息')
    .addOption(
      new Option('--channel <channel>', '指定通道：all | web-push | feishu')
        .choices(['all', 'web-push', 'feishu'])
        .default('all'),
    )
    .option('--session <sessionId>', '可选关联会话 ID，用于验证点击跳转或话题续聊')
    .option('--json', '输出结构化 JSON')
    .action(async (opts: { channel: 'all' | 'web-push' | 'feishu'; session?: string }) => {
      output(
        await client().sendTest({
          channel: opts.channel,
          ...(opts.session ? { sessionId: opts.session } : {}),
        }),
      );
    });

  notifyCommand
    .command('pair')
    .description('生成一次性飞书绑定配对码，发给飞书机器人完成账号绑定')
    .option('--json', '输出结构化 JSON')
    .action(async () => {
      output(await client().createFeishuPairCode());
    });

  notifyCommand
    .command('unpair')
    .description('解除当前用户的飞书账号绑定')
    .option('--json', '输出结构化 JSON')
    .action(async () => {
      output(await client().unbindFeishu());
    });
}
