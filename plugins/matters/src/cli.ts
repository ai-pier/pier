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
  matterDefaultPermissionModes,
  matterSessionRoles,
  matterSessionWorkStates,
  type MatterDefaultPermissionMode,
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
    .option('--supervisor <sessionId>', '回调主控会话 ID')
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
          role: MatterSessionRole;
          device?: string;
          mcp?: PierMcpAccess;
          maxAutoRounds?: number;
          requestId?: string;
        },
      ) => {
        const { provider, model, effort, permissionMode } = opts;
        if (provider && !providerIdPattern.test(provider))
          throw new InvalidArgumentError('无效的通道 ID');
        const requestId = opts.requestId ?? randomUUID();
        const text = opts.stdin ? await readText(process.stdin) : (opts.text ?? opts.goal);
        console.error('operationId=' + requestId);
        const { receipt } = await client().dispatchMatterSession({
          matterId,
          goal: opts.goal,
          agent: opts.agent,
          cwd: opts.cwd ?? (opts.supervisor ? undefined : process.cwd()),
          text,
          supervisorSessionId: opts.supervisor,
          childRole: opts.role,
          deviceId: opts.device,
          settings: { provider, model, effort, permissionMode },
          pierMcp: opts.mcp,
          acceptanceCriteria: opts.acceptance,
          maxAutoRounds: opts.maxAutoRounds,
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
    .description('将会话移出事项，恢复为独立会话')
    .action(async (sessionId: string) => output(await client().unassignSessionMatter(sessionId)));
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
    .action(
      async (
        matterId: string,
        supervisorSessionId: string,
        childSessionId: string,
        opts: { goal: string; acceptance?: string; maxAutoRounds?: string },
      ) =>
        output(
          await client().createDelegation({
            matterId,
            supervisorSessionId,
            childSessionId,
            goal: opts.goal,
            ...(opts.acceptance && { acceptanceCriteria: opts.acceptance }),
            ...(opts.maxAutoRounds !== undefined && { maxAutoRounds: Number(opts.maxAutoRounds) }),
          }),
        ),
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
