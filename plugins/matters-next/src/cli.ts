import { randomUUID } from 'node:crypto';
import { type Command, InvalidArgumentError, Option } from 'commander';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { matterLimits, memoryKeySchema } from './schemas.ts';
import { matterApi, queryString } from './tools.ts';

function json(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new InvalidArgumentError('需要有效的 JSON。');
  }
}

function integer(value: string) {
  if (!/^\d+$/.test(value)) throw new InvalidArgumentError('需要非负整数。');
  return Number(value);
}

function launch(command: Command) {
  return command
    .option('--agent <agent>', '目标运行时')
    .option('--device <deviceId>', '目标设备')
    .option('--cwd <dir>', '工作目录')
    .option('--provider <provider>', '模型通道')
    .option('--model <model>', '模型')
    .option('--effort <effort>', '思考深度')
    .option('--permission-mode <mode>', '权限模式')
    .addOption(new Option('--mcp <mode>', 'Pier MCP 访问范围').choices(['read', 'read-write']))
    .option('--request-id <uuid>', '创建操作 ID');
}

interface LaunchCliOptions {
  agent?: string;
  cwd?: string;
  device?: string;
  provider?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  mcp?: string;
  requestId?: string;
}

function target(opts: LaunchCliOptions) {
  const { agent, cwd, device, provider, model, effort, permissionMode, mcp } = opts;
  const requestId = opts.requestId ?? randomUUID();
  console.error('operationId=' + requestId);
  return {
    requestId,
    agent,
    cwd,
    deviceId: device,
    pierMcp: mcp,
    settings:
      provider || model || effort || permissionMode
        ? { provider, model, effort, permissionMode }
        : undefined,
  };
}

function parseMaxAutoRounds(value: string) {
  const trimmed = value.trim();
  const rounds = /^-?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(rounds) || rounds < 0 || rounds > matterLimits.maxAutoRounds) {
    throw new InvalidArgumentError(
      `打回次数上限必须是 0 到 ${matterLimits.maxAutoRounds} 的整数。`,
    );
  }
  return rounds;
}

function task(command: Command) {
  return command
    .requiredOption('--goal <text>', '任务目标')
    .option('--acceptance <text>', '验收标准')
    .option(
      '--max-auto-rounds <n>',
      `打回次数上限（0-${matterLimits.maxAutoRounds}，默认 ${matterLimits.defaultMaxAutoRounds}）`,
      parseMaxAutoRounds,
    );
}

export function registerCli(ctx: PierPluginCliContext) {
  const matter = (ctx.program as Command).command('matter').description('事项、共享记忆与托管验收');
  const encode = encodeURIComponent;
  async function request(path: string, method = 'GET', payload?: unknown) {
    const client = ctx.client() as PierClient;
    ctx.output(
      await client.requestJson(matterApi + path, {
        method,
        ...(payload !== undefined && {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
      }),
    );
  }

  matter
    .command('list')
    .description('列出事项')
    .option('--parent <id>', '筛选上级，root 表示仅看根级')
    .option('--all', '包含已归档事项')
    .action(({ parent, all }) =>
      request('/matters' + queryString({ parentId: parent, includeArchived: all })),
    );

  matter
    .command('create <title>')
    .description('创建事项')
    .option('--parent <id>', '上级事项')
    .option('--summary <text>', '事项摘要')
    .action((title, { parent, summary }) =>
      request('/matters', 'POST', { title, parentId: parent, summary }),
    );

  matter
    .command('update <matterId>')
    .description('更新事项')
    .option('--title <text>', '事项标题')
    .option('--summary <text>', '事项摘要')
    .option('--parent <id>', '上级事项，root 表示移至顶层')
    .addOption(new Option('--status <status>', '状态').choices(['active', 'archived']))
    .action((id, { title, summary, parent, status }) =>
      request('/matters/' + encode(id), 'PATCH', {
        title,
        summary,
        status,
        parentId: parent === 'root' ? null : parent,
      }),
    );

  launch(matter.command('start <title>').alias('bootstrap'))
    .description('建事项并绑定或启动主控')
    .option('--parent <id>', '上级事项')
    .option('--summary <text>', '事项摘要')
    .addOption(new Option('--session <id>', '已有主控会话').conflicts(['prompt', 'coldStart']))
    .option('--prompt <text>', '新主控首条指令，可配合 --agent 和 --cwd')
    .addOption(
      new Option(
        '--cold-start',
        '自动以主控冷启动模式开工（先摸底目录/线索再确认偏好），无需手写 --prompt',
      ).conflicts('session'),
    )
    .option('--memory <text>', '初始共享记忆')
    .action(
      (
        title: string,
        opts: LaunchCliOptions & {
          summary?: string;
          parent?: string;
          session?: string;
          prompt?: string;
          coldStart?: boolean;
          memory?: string;
        },
      ) => {
        const trimmedPrompt = opts.prompt?.trim();
        const shouldLaunch = opts.prompt !== undefined || Boolean(opts.coldStart);
        const launchTarget = shouldLaunch
          ? { ...target(opts), cwd: opts.cwd ?? process.cwd() }
          : undefined;
        return request('/bootstrap', 'POST', {
          title,
          summary: opts.summary,
          parentId: opts.parent,
          coordinatorSessionId: opts.session,
          initialMemory: opts.memory && { content: opts.memory },
          ...(launchTarget && {
            ...launchTarget,
            ...(trimmedPrompt
              ? { prompt: opts.prompt }
              : opts.prompt !== undefined && !opts.coldStart
                ? { prompt: opts.prompt }
                : { launchCoordinator: true }),
          }),
        });
      },
    );

  matter
    .command('show <id>')
    .description('查看事项上下文')
    .option('--session', '按会话 ID 查询')
    .option('--query <text>', '搜索花名册')
    .option('--only-active', '仅活跃会话')
    .option('--descendants', '包含下级事项')
    .action((id, { session, query, onlyActive, descendants }) =>
      request(
        (session ? '/sessions/' : '/matters/') +
          encode(id) +
          '/context' +
          queryString({ query, onlyActive, includeDescendants: descendants }),
      ),
    );

  matter
    .command('assign <matterId> <sessionId>')
    .description('将会话加入事项')
    .addOption(new Option('--role <role>', '角色').choices(['member', 'coordinator']))
    .addOption(new Option('--mode <mode>', '参与方式').choices(['organize', 'collaborate']))
    .action((matterId, id, { role, mode }) =>
      request('/sessions/' + encode(id) + '/assign', 'POST', { matterId, role, contextMode: mode }),
    );

  matter
    .command('unassign <sessionId>')
    .description('解除会话归属')
    .action((id) => request('/sessions/' + encode(id) + '/assign', 'DELETE'));

  matter
    .command('note <sessionId>')
    .description('更新会话索引，不改变托管状态')
    .option('--summary <text>', '简短摘要')
    .option('--tags <list>', '以逗号分隔的标签')
    .addOption(new Option('--state <state>', '工作状态').choices(['active', 'done', 'archived']))
    .action((id, { summary, tags, state }) =>
      request('/sessions/' + encode(id) + '/note', 'PATCH', {
        summary,
        tags: tags?.split(',').filter(Boolean),
        workState: state,
      }),
    );

  matter
    .command('memory <matterId>')
    .description('查看、写入或删除事项共享记忆')
    .addOption(new Option('--set <key>', '写入记忆，需提供标题和正文').conflicts('delete'))
    .option('--title <text>', '记忆标题')
    .option('--content <text>', '记忆正文')
    .option('--delete <key>', '删除记忆')
    .action((id, opts) => {
      const memory = '/matters/' + encode(id) + '/memory';
      if (opts.set === undefined && opts.delete === undefined) return request(memory);
      const key = memoryKeySchema.safeParse(opts.set ?? opts.delete);
      if (!key.success) return matter.error('记忆键格式无效。');
      const path = memory + '/' + encode(key.data);
      return opts.delete
        ? request(path, 'DELETE')
        : request(path, 'PUT', { title: opts.title, content: opts.content });
    });

  launch(task(matter.command('dispatch <matterId>')))
    .description('派发正式子会话')
    .requiredOption('--supervisor <id>', '主控会话 ID')
    .option('--text <text>', '首条指令，默认使用目标')
    .addOption(new Option('--role <role>', '子会话角色').choices(['member', 'coordinator']))
    .addOption(
      new Option('--mode <mode>', '执行、只读审查或盲出方案').choices(['work', 'review', 'plan']),
    )
    .addOption(new Option('--worktree <mode>', '工作副本策略').choices(['auto', 'create', 'none']))
    .option('--base-branch <branch>', '副本基线分支')
    .action((matterId, opts) =>
      request('/dispatch', 'POST', {
        ...target(opts),
        matterId,
        supervisorSessionId: opts.supervisor,
        goal: opts.goal,
        acceptanceCriteria: opts.acceptance,
        maxAutoRounds: opts.maxAutoRounds,
        childRole: opts.role,
        prompt: opts.text,
        mode: opts.mode,
        worktree: opts.worktree,
        baseBranch: opts.baseBranch,
      }),
    );

  task(matter.command('delegate <matterId> <supervisorSessionId> <childSessionId>'))
    .description('托管已有会话')
    .action((matterId, supervisorSessionId, childSessionId, { goal, acceptance, maxAutoRounds }) =>
      request('/delegations', 'POST', {
        matterId,
        supervisorSessionId,
        childSessionId,
        goal,
        acceptanceCriteria: acceptance,
        maxAutoRounds,
      }),
    );

  matter
    .command('delegations [matterId]')
    .description('查询托管单和验收版本')
    .option('--status <status>', '按状态筛选')
    .option('--open', '仅未完结')
    .action((matterId, opts) =>
      request('/delegations' + queryString({ matterId, status: opts.status, onlyOpen: opts.open })),
    );

  matter
    .command('delegation <delegationId>')
    .description('查询托管单及每轮验收记录')
    .action((id) => request('/delegations/' + encode(id)));

  matter
    .command('review <delegationId>')
    .description('按版本显式验收')
    .requiredOption('--review-rev <n>', '当前验收版本', integer)
    .addOption(
      new Option('--decision <value>', '决定')
        .choices(['accept', 'revise', 'escalate'])
        .makeOptionMandatory(),
    )
    .requiredOption('--summary <text>', '验收结论')
    .option('--caller-session-id <id>', '主控会话 ID')
    .option(
      '--findings <json>',
      '问题数组，每项含 level、title、triggerPath、fix，可选 location',
      json,
    )
    .option('--revision-message <text>', '补充返工要求')
    .option('--options <text...>', '升级选项')
    .action((id, opts) => request('/delegations/' + encode(id) + '/review', 'POST', opts));

  matter
    .command('escalate <delegationId>')
    .description('上报卡点')
    .requiredOption('--reason <text>', '阻塞原因')
    .option('--caller-session-id <id>', '发起会话 ID')
    .option('--options <text...>', '建议选项')
    .action((id, opts) => request('/delegations/' + encode(id) + '/escalate', 'POST', opts));

  for (const [action, label] of Object.entries({
    takeover: '接管托管单，保留子会话运行',
    resume: '恢复托管，重新核对子会话',
    cancel: '取消托管，清理无改动的托管副本',
  })) {
    matter
      .command(action + ' <delegationId>')
      .description(label)
      .action((id) => request('/delegations/' + encode(id) + '/' + action, 'POST', {}));
  }

  matter
    .command('cleanup <delegationId>')
    .description('清理干净且已合并的托管副本')
    .option('--target-branch <branch>', '核对已合入的目标分支')
    .action((id, opts) =>
      request('/delegations/' + encode(id) + '/worktree/cleanup', 'POST', opts),
    );

  matter
    .command('settings')
    .description('查看或更新归组及派发偏好')
    .option('--set <json>', '要更新的字段', json)
    .action(({ set }) =>
      set === undefined ? request('/settings') : request('/settings', 'PATCH', set),
    );
}
