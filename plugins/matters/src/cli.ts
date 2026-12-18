import { type Command, Option, InvalidArgumentError } from 'commander';
import { randomUUID } from 'node:crypto';
import { text as readText } from 'node:stream/consumers';
import {
  pierMcpAccessModes,
  providerIdPattern,
  type ReplySettings,
  type PierMcpAccess,
} from '@ai-pier/core';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { MattersClient } from './client.ts';
import {
  delegationStatuses,
  matterDefaultPermissionModes,
  matterMemoryKeyPattern,
  matterSessionRoles,
  matterSessionWorkStates,
  type DelegationStatus,
  type MatterDefaultPermissionMode,
  type MatterPolicyInput,
  type MatterSessionRole,
  type MatterSessionWorkState,
} from './model.ts';
export function registerCli(ctx: PierPluginCliContext) {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new MattersClient(ctx.client() as PierClient);
  const matterCommand = program
    .command('matter')
    .description('管理多级事项分组、共享记忆与多主会话递归托管');
  matterCommand
    .command('list')
    .description('查看事项工作区快照或按父事项列出')
    .option('--parent <matterId>', '按父事项 ID 筛选（传 root 仅看根级）')
    .option('--all', '包含已归档事项')
    .action(async (opts: { parent?: string; all?: boolean }) =>
      output(
        opts.parent !== undefined
          ? await client().listMatters({
              parentId: opts.parent === 'root' ? null : opts.parent,
              includeArchived: !!opts.all,
            })
          : await client().mattersWorkspace(),
      ),
    );
  matterCommand
    .command('start <title>')
    .description('一步自举新建事项：可选原地升格已有会话为主控或直启新主控，并同步写入初始共享记忆')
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
    .option('--agent <agent>', '配合 --prompt / --cold-start 指定目标运行时（省略自动推断）')
    .option('--cwd <dir>', '配合 --prompt / --cold-start 指定工作目录（默认当前目录）')
    .option('--device <deviceId>', '配合 --prompt / --cold-start 指定目标设备')
    .option(
      '--permission-mode <mode>',
      '权限模式（配合 --prompt / --cold-start 传给新主控，否则设为事项默认策略）',
    )
    .option('--provider <id>', '配合 --prompt / --cold-start 指定模型通道')
    .option('--model <model>', '配合 --prompt / --cold-start 指定模型')
    .option('--effort <effort>', '配合 --prompt / --cold-start 指定思考深度')
    .addOption(
      new Option(
        '--mcp <mode>',
        '配合 --prompt / --cold-start 指定 Pier MCP 模式（省略时按能力自动启用）',
      ).choices([...pierMcpAccessModes]),
    )
    .option('--memory <text>', '一步写入新事项初始共享记忆正文')
    .option('--memory-key <slug>', '初始共享记忆主题键（默认 context，配合 --memory）')
    .option('--memory-title <title>', '初始共享记忆标题（配合 --memory）')
    .option('--max-auto-rounds <n>', '默认自动推进打回上限（0-10）', (value) => {
      const rounds = Number(value);
      if (!Number.isInteger(rounds)) throw new InvalidArgumentError('自动推进轮次必须为整数');
      return rounds;
    })
    .option('--no-auto-wake', '关闭子会话完成自动唤醒主控会话')
    .option('--request-id <uuid>', '幂等操作标识（配合 --prompt）')
    .action(
      async (
        title: string,
        opts: {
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
        const shouldLaunch = opts.prompt !== undefined || Boolean(opts.coldStart);
        const policy: MatterPolicyInput = {
          ...(opts.maxAutoRounds !== undefined && { defaultMaxAutoRounds: opts.maxAutoRounds }),
          ...(opts.autoWake === false && { autoWakeSupervisors: false }),
        };
        if (!shouldLaunch && opts.permissionMode) {
          if (
            !matterDefaultPermissionModes.includes(
              opts.permissionMode as MatterDefaultPermissionMode,
            )
          ) {
            throw new InvalidArgumentError(
              `未传 --prompt 或 --cold-start 时 --permission-mode 仅支持：${matterDefaultPermissionModes.join(', ')}`,
            );
          }
          policy.defaultPermissionMode = opts.permissionMode as MatterDefaultPermissionMode;
        }
        const requestId = shouldLaunch ? (opts.requestId ?? randomUUID()) : opts.requestId;
        if (shouldLaunch && requestId) {
          console.error('operationId=' + requestId);
        }
        output(
          await client().bootstrapMatter({
            title,
            ...(opts.summary && { summary: opts.summary }),
            ...(opts.parent && { parentId: opts.parent }),
            ...(Object.keys(policy).length > 0 && { policy }),
            ...(opts.session && { coordinatorSessionId: opts.session }),
            ...(shouldLaunch && {
              ...(trimmedPrompt
                ? { prompt: opts.prompt }
                : opts.prompt !== undefined && !opts.coldStart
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
  matterCommand
    .command('create <title>')
    .description('创建事项或子事项分组')
    .option('--parent <matterId>', '上级事项 ID（支持多级嵌套）')
    .option('--summary <text>', '事项背景与目标说明')
    .option('--max-auto-rounds <n>', '默认自动推进打回上限（0-10）')
    .option('--no-auto-wake', '关闭子会话完成自动唤醒主控会话')
    .addOption(
      new Option(
        '--permission-mode <mode>',
        '事项默认权限策略（可选，按目标运行时对称映射）',
      ).choices([...matterDefaultPermissionModes]),
    )
    .action(
      async (
        title: string,
        opts: {
          parent?: string;
          summary?: string;
          maxAutoRounds?: string;
          autoWake?: boolean;
          permissionMode?: MatterDefaultPermissionMode;
        },
      ) =>
        output(
          await client().createMatter({
            title,
            ...(opts.parent && { parentId: opts.parent }),
            ...(opts.summary && { summary: opts.summary }),
            policy: {
              ...(opts.maxAutoRounds !== undefined && {
                defaultMaxAutoRounds: Number(opts.maxAutoRounds),
              }),
              ...(opts.autoWake === false && { autoWakeSupervisors: false }),
              ...(opts.permissionMode && { defaultPermissionMode: opts.permissionMode }),
            },
          }),
        ),
    );
  matterCommand
    .command('update <matterId>')
    .description('更新已有事项的默认权限策略等字段')
    .addOption(
      new Option(
        '--permission-mode <mode>',
        '事项默认权限档位（full-access / auto / ask / read-only，按目标运行时对称映射）',
      ).choices([...matterDefaultPermissionModes]),
    )
    .option('--clear-permission-mode', '清除事项默认权限档位，改为继承父事项或工作区默认')
    .option('--summary <text>', '更新事项背景与目标说明')
    .action(
      async (
        matterId: string,
        opts: {
          permissionMode?: MatterDefaultPermissionMode;
          clearPermissionMode?: boolean;
          summary?: string;
        },
      ) => {
        if (opts.permissionMode && opts.clearPermissionMode) {
          throw new InvalidArgumentError(
            '--permission-mode 与 --clear-permission-mode 不能同时使用',
          );
        }
        const policy: MatterPolicyInput = {};
        if (opts.permissionMode) policy.defaultPermissionMode = opts.permissionMode;
        if (opts.clearPermissionMode) policy.defaultPermissionMode = null;
        if (opts.summary === undefined && Object.keys(policy).length === 0) {
          throw new InvalidArgumentError('请至少指定一个更新项，例如 --permission-mode <mode>。');
        }
        output(
          await client().updateMatter(matterId, {
            ...(opts.summary !== undefined && { summary: opts.summary }),
            ...(Object.keys(policy).length > 0 && { policy }),
          }),
        );
      },
    );
  matterCommand
    .command('show <matterId>')
    .description('查看事项上下文、继承记忆、成员会话与托管进度')
    .option('--session <sessionId>', '可选聚焦会话 ID')
    .option('--query <text>', '搜索会话花名册')
    .option('--only-active', '仅返回活跃成员')
    .option('--descendants', '包含后代事项成员')
    .action(
      async (
        matterId: string,
        opts: { session?: string; query?: string; onlyActive?: boolean; descendants?: boolean },
      ) =>
        output(
          await client().getMatter(matterId, {
            sessionId: opts.session,
            query: opts.query,
            onlyActive: opts.onlyActive,
            includeDescendants: opts.descendants,
          }),
        ),
    );
  matterCommand
    .command('note <sessionId>')
    .description('更新事项会话索引')
    .addOption(new Option('--summary <text>', '简短摘要').conflicts('clearSummary'))
    .addOption(new Option('--tags <a,b>', '逗号分隔的标签').conflicts('clearTags'))
    .addOption(new Option('--state <state>', '工作状态').choices([...matterSessionWorkStates]))
    .option('--clear-summary', '清空摘要及水位')
    .option('--clear-tags', '清空标签')
    .action(
      async (
        sessionId: string,
        opts: {
          summary?: string;
          tags?: string;
          state?: MatterSessionWorkState;
          clearSummary?: boolean;
          clearTags?: boolean;
        },
      ) => {
        output(
          await client().updateMatterSessionIndex(sessionId, {
            summary: opts.clearSummary ? null : opts.summary,
            tags: opts.clearTags ? [] : opts.tags?.split(','),
            workState: opts.state,
          }),
        );
      },
    );
  matterCommand
    .command('dispatch <matterId>')
    .description('派发正式事项子会话，默认继承主控配置')
    .option('--agent <agent>', '目标运行时，无主控时必填')
    .requiredOption('--goal <text>', '子任务目标')
    .option('--cwd <dir>', '工作目录，无主控时默认当前目录')
    .addOption(new Option('--text <text>', '首条指令，默认使用目标').conflicts('stdin'))
    .option('--stdin', '从标准输入读取首条指令')
    .option('--acceptance <text>', '验收标准')
    .option(
      '--supervisor <sessionId>',
      '回调主控会话 ID（省略时自动绑定已绑定 PIER_SESSION_ID 或事项唯一主控）',
    )
    .option('--no-delegate', '仅派发事项成员会话，不自动建立托管回调')
    .addOption(
      new Option('--role <role>', '子会话角色').choices([...matterSessionRoles]).default('member'),
    )
    .option('--device <deviceId>', '目标设备')
    .option('--provider <id>', '模型通道')
    .option('--model <model>', '模型')
    .option('--effort <effort>', '思考深度')
    .option('--permission-mode <mode>', '权限模式')
    .addOption(
      new Option('--mcp <mode>', 'Pier MCP 访问模式（省略时按目标运行时能力自动启用）').choices([
        ...pierMcpAccessModes,
      ]),
    )
    .option('--max-auto-rounds <n>', '自动推进轮次上限', (value) => {
      const rounds = Number(value);
      if (!Number.isInteger(rounds)) throw new InvalidArgumentError('自动推进轮次必须为整数');
      return rounds;
    })
    .option('--request-id <uuid>', '幂等操作标识')
    .option('--no-auto-callback', '观察型派发：子会话只追踪进度，完成/需介入时不自动回调唤醒主控')
    .action(
      async (
        matterId: string,
        opts: ReplySettings & {
          agent?: string;
          goal: string;
          cwd?: string;
          text?: string;
          stdin?: boolean;
          acceptance?: string;
          supervisor?: string;
          delegate?: boolean;
          role: MatterSessionRole;
          device?: string;
          mcp?: PierMcpAccess;
          maxAutoRounds?: number;
          autoCallback?: boolean;
          requestId?: string;
        },
      ) => {
        const { provider, model, effort, permissionMode } = opts;
        if (provider && !providerIdPattern.test(provider))
          throw new InvalidArgumentError('无效的通道 ID');
        const requestId = opts.requestId ?? randomUUID();
        const text = opts.stdin ? await readText(process.stdin) : (opts.text ?? opts.goal);
        const noDelegate = opts.delegate === false;
        const supervisorSessionId = noDelegate
          ? undefined
          : (opts.supervisor ?? (process.env.PIER_SESSION_ID?.trim() || undefined));
        console.error('operationId=' + requestId);
        const { receipt } = await client().dispatchMatterSession({
          matterId,
          goal: opts.goal,
          agent: opts.agent,
          cwd: opts.cwd ?? (noDelegate ? process.cwd() : undefined),
          text,
          ...(supervisorSessionId && { supervisorSessionId }),
          ...(noDelegate && { delegate: false }),
          childRole: opts.role,
          deviceId: opts.device,
          settings: { provider, model, effort, permissionMode },
          pierMcp: opts.mcp,
          acceptanceCriteria: opts.acceptance,
          maxAutoRounds: opts.maxAutoRounds,
          ...(opts.autoCallback === false && { autoCallback: false }),
          requestId,
        });
        output(receipt);
      },
    );
  matterCommand
    .command('assign <matterId> <sessionId>')
    .description('将会话归入事项（主控默认协作，成员默认仅归类）')
    .option('--role <role>', '角色：member 或 coordinator', 'member')
    .option('--mode <mode>', '协作模式：organize（仅归类）或 collaborate（参与协作）')
    .action(
      async (
        matterId: string,
        sessionId: string,
        opts: { role: 'member' | 'coordinator'; mode?: 'organize' | 'collaborate' },
      ) =>
        output(
          await client().assignSessionMatter(matterId, {
            sessionId,
            role: opts.role,
            contextMode: opts.mode,
          }),
        ),
    );
  matterCommand
    .command('unassign <sessionId>')
    .description('将会话移出事项，恢复为独立会话（默认级联取消原事项下该会话未完结的托管单）')
    .option('--keep-delegations', '保留原事项下未完结的托管单，不自动取消', false)
    .action(async (sessionId: string, opts: { keepDelegations?: boolean }) =>
      output(
        await client().unassignSessionMatter(sessionId, {
          ...(opts.keepDelegations && { cancelDelegations: false }),
        }),
      ),
    );
  matterCommand
    .command('memory <matterId>')
    .description('查看或写入事项共享记忆（自动展示父级继承记忆）')
    .option('--set <key>', '写入或更新指定 key 的记忆')
    .option('--title <title>', '记忆标题（配合 --set）')
    .option('--content <text>', '记忆正文（配合 --set）')
    .option('--delete <key>', '删除指定 key 的记忆')
    .action(
      async (
        matterId: string,
        opts: { set?: string; title?: string; content?: string; delete?: string },
      ) => {
        if (opts.delete) return output(await client().deleteMatterMemory(matterId, opts.delete));
        if (opts.set) {
          if (!opts.title || !opts.content) {
            throw new InvalidArgumentError('--set 需要同时提供 --title 和 --content');
          }
          return output(
            await client().upsertMatterMemory(matterId, {
              key: opts.set,
              title: opts.title,
              content: opts.content,
              updatedBy: 'cli',
            }),
          );
        }
        return output(await client().getMatterMemory(matterId));
      },
    );
  matterCommand
    .command('delegate <matterId> <supervisorSessionId> <childSessionId>')
    .description('建立递归托管关系（支持多主会话与多层主控托管主控）')
    .requiredOption('--goal <text>', '子任务目标')
    .option('--acceptance <text>', '验收标准')
    .option('--max-auto-rounds <n>', '自动推进轮次上限')
    .option('--no-auto-callback', '观察型：只追踪进度与关系，不自动回调主控')
    .action(
      async (
        matterId: string,
        supervisorSessionId: string,
        childSessionId: string,
        opts: { goal: string; acceptance?: string; maxAutoRounds?: string; autoCallback?: boolean },
      ) =>
        output(
          await client().createDelegation({
            matterId,
            supervisorSessionId,
            childSessionId,
            goal: opts.goal,
            ...(opts.acceptance && { acceptanceCriteria: opts.acceptance }),
            ...(opts.maxAutoRounds !== undefined && { maxAutoRounds: Number(opts.maxAutoRounds) }),
            ...(opts.autoCallback === false && { autoCallback: false }),
          }),
        ),
    );
  matterCommand
    .command('delegations [matterId]')
    .description('列出事项托管单详情（可按事项 ID、状态、主控/子会话或仅未完结筛选）')
    .option(
      '--status <statuses>',
      `按状态筛选（逗号分隔，可选值：${delegationStatuses.join(', ')}）`,
    )
    .option('--supervisor <sessionId>', '按主控会话 ID 筛选')
    .option('--child <sessionId>', '按子会话 ID 筛选')
    .option('--open', '仅列出未完结（非 completed / cancelled）的托管单')
    .action(
      async (
        matterId: string | undefined,
        opts: { status?: string; supervisor?: string; child?: string; open?: boolean },
      ) => {
        const statuses = opts.status
          ? opts.status
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        if (statuses?.some((s) => !delegationStatuses.includes(s as DelegationStatus))) {
          throw new InvalidArgumentError(
            `无效的托管状态，可选值：${delegationStatuses.join(', ')}`,
          );
        }
        output(
          await client().listDelegations({
            ...(matterId && { matterId }),
            ...(statuses?.length && { status: statuses as DelegationStatus[] }),
            ...(opts.supervisor && { supervisorSessionId: opts.supervisor }),
            ...(opts.child && { childSessionId: opts.child }),
            ...(opts.open && { onlyOpen: true }),
          }),
        );
      },
    );
  matterCommand
    .command('delegation <delegationId> [nestedId]')
    .description(
      '查询/更新/收口指定托管单（支持 `pier matter delegation <id> --status completed|cancelled|active` 或 `delegation update <id> ...`）',
    )
    .addOption(
      new Option(
        '--status <status>',
        '目标托管状态（验收通过用 completed，取消用 cancelled，恢复用 active）',
      ).choices([...delegationStatuses]),
    )
    .option('--summary <text>', '更新结论或进展摘要')
    .option('--supervisor <sessionId>', '转交主控会话 ID')
    .option('--goal <text>', '更新任务目标')
    .option('--acceptance <text>', '更新验收标准')
    .option('--max-auto-rounds <n>', '更新自动推进轮次上限', (value) => {
      const rounds = Number(value);
      if (!Number.isInteger(rounds)) throw new InvalidArgumentError('自动推进轮次必须为整数');
      return rounds;
    })
    .option('--reset-auto-rounds', '重置自动推进计数')
    .option('--auto-callback', '恢复自动回调主控（自动推进托管）')
    .option('--no-auto-callback', '设为观察型托管，不自动回调主控')
    .option('--clear-escalation', '清除当前人工升级记录')
    .action(
      async (
        first: string,
        second: string | undefined,
        opts: {
          status?: DelegationStatus;
          summary?: string;
          supervisor?: string;
          goal?: string;
          acceptance?: string;
          maxAutoRounds?: number;
          resetAutoRounds?: boolean;
          autoCallback?: boolean;
          clearEscalation?: boolean;
        },
      ) => {
        const isUpdateAlias = first === 'update' && Boolean(second);
        const isDeleteAlias = first === 'delete' && Boolean(second);
        const delegationId = isUpdateAlias || isDeleteAlias ? second! : first;
        if (isDeleteAlias) {
          output(await client().deleteDelegation(delegationId));
          return;
        }
        const patch = {
          ...(opts.status !== undefined && { status: opts.status }),
          ...(opts.summary !== undefined && { lastSummary: opts.summary }),
          ...(opts.supervisor !== undefined && { supervisorSessionId: opts.supervisor }),
          ...(opts.goal !== undefined && { goal: opts.goal }),
          ...(opts.acceptance !== undefined && { acceptanceCriteria: opts.acceptance }),
          ...(opts.maxAutoRounds !== undefined && { maxAutoRounds: opts.maxAutoRounds }),
          ...(opts.resetAutoRounds && { resetAutoRounds: true }),
          ...(opts.autoCallback !== undefined && { autoCallback: opts.autoCallback }),
          ...(opts.clearEscalation && { escalation: null }),
        };
        if (Object.keys(patch).length === 0) {
          throw new InvalidArgumentError(
            '请至少指定一个更新项，例如 `--status completed`、`--status cancelled`、`--status active` 或 `--summary "..."`。',
          );
        }
        output(await client().updateDelegation(delegationId, patch));
      },
    );
  matterCommand
    .command('escalate <delegationId>')
    .description('将托管任务升级至工作台「待介入」')
    .requiredOption('--reason <text>', '升级原因')
    .option('--option <text...>', '可选建议方案（可重复传多次）')
    .action(async (delegationId: string, opts: { reason: string; option?: string[] }) =>
      output(
        await client().escalateDelegation(delegationId, {
          reason: opts.reason,
          ...(opts.option?.length && { options: opts.option }),
          raisedBy: 'cli',
          toHuman: true,
        }),
      ),
    );
}
