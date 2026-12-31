import { type Command, Option, InvalidArgumentError } from 'commander';
import { randomUUID } from 'node:crypto';
import { text as readText } from 'node:stream/consumers';
import {
  pierMcpAccessModes,
  providerIdPattern,
  type ReplySettings,
  type PierMcpAccess,
} from '@ai-pier/core';
import { routingRiskLevels, type RoutingNeed, type RoutingRiskLevel } from '@ai-pier/core/routing';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { MattersClient } from './client.ts';
import {
  buildCliReceipt,
  buildCliRoutingBudget,
  parseCallbackBatchWindowMs,
  parseCliNonNegInt,
  parseRouteRole,
  parseRoutingNeeds,
  parseWeeklyReservePercent,
  registerContextPackCli,
} from './cli-context-packs.ts';
import {
  deliveryReceiptLimits,
  deliveryReceiptOutcomes,
  deliveryReceiptTestStatuses,
  type DeliveryReceiptOutcome,
  type DeliveryReceiptTestStatus,
} from './delivery-receipt.ts';
import { registerHandoverCli } from './cli-handover.ts';
import { registerGrantCli } from './cli-grants.ts';
import { registerMatterOpsCli } from './cli-ops.ts';
import { registerNativeGroupsCli } from './cli-native-groups.ts';
import { registerDirectoryCli } from './cli-directory.ts';
import { registerGlobalMemoryCli } from './cli-global-memory.ts';
import { registerStarterTemplatesCli } from './cli-templates.ts';
import {
  attachMatterJsonOption,
  collectRepeatableString,
  defaultMaxRoundsHint,
  maxRoundsRange,
  parseCliStallEscalationAlerts,
  parseCliStallTimeout,
  parseMaxAutoRounds,
  registerDelegationCli,
} from './cli-delegations.ts';
import {
  dispatchModeHelp,
  dispatchModes,
  worktreePolicies,
  type DispatchMode,
  type WorktreePolicy,
  matterContextModes,
  matterDefaultPermissionModes,
  matterSessionRoles,
  matterSessionWorkStates,
  matterStatuses,
  type MatterContextMode,
  type MatterDefaultPermissionMode,
  type MatterPolicyInput,
  type MatterSessionRole,
  type MatterSessionWorkState,
  type MatterStatus,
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
    .description(
      '查看事项工作区快照（无 --parent 时返回对象 { enabled, revision, matters, bindings, delegations, memoryCounts }）或按父事项列出（传 --parent 时返回事项数组 [...]）',
    )
    .option('--parent <matterId>', '按父事项 ID 筛选（传 root 仅看根级；传入此项时返回裸数组）')
    .option('--all', '包含已归档事项（配合 --parent 使用）')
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
  registerStarterTemplatesCli(matterCommand, client, output);
  matterCommand
    .command('create <title>')
    .description('创建事项或子事项分组')
    .option('--parent <matterId>', '上级事项 ID（支持多级嵌套）')
    .option('--summary <text>', '事项背景与目标说明')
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
          maxAutoRounds?: number;
          callbackBatchWindow?: number;
          stallTimeout?: number;
          stallEscalationAlerts?: number;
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
                defaultMaxAutoRounds: opts.maxAutoRounds,
              }),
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
              ...(opts.permissionMode && { defaultPermissionMode: opts.permissionMode }),
            },
          }),
        ),
    );
  matterCommand
    .command('update <matterId>')
    .description('更新已有事项的标题、状态、上级事项、默认权限策略、自动推进轮次、合批窗口等字段')
    .option('--title <text>', '更新事项标题')
    .addOption(
      new Option('--status <status>', `更新事项状态（${matterStatuses.join(' / ')}）`).choices([
        ...matterStatuses,
      ]),
    )
    .option('--parent <matterId>', '上级事项 ID（传 root 移回顶层根事项）')
    .addOption(
      new Option(
        '--permission-mode <mode>',
        '事项默认权限档位（full-access / auto / ask / read-only，按目标运行时对称映射）',
      ).choices([...matterDefaultPermissionModes]),
    )
    .option('--clear-permission-mode', '清除事项默认权限档位，改为继承父事项或工作区默认')
    .option('--max-auto-rounds <n>', defaultMaxRoundsHint, parseMaxAutoRounds)
    .option(
      '--callback-batch-window <ms>',
      '并行回调短窗合批毫秒数（0-60000，传 0 关闭）',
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
    .option('--summary <text>', '更新事项背景与目标说明')
    .action(
      async (
        matterId: string,
        opts: {
          title?: string;
          status?: MatterStatus;
          parent?: string;
          permissionMode?: MatterDefaultPermissionMode;
          clearPermissionMode?: boolean;
          maxAutoRounds?: number;
          callbackBatchWindow?: number;
          stallTimeout?: number;
          stallEscalationAlerts?: number;
          summary?: string;
        },
      ) => {
        if (opts.permissionMode && opts.clearPermissionMode) {
          throw new InvalidArgumentError(
            '--permission-mode 与 --clear-permission-mode 不能同时使用',
          );
        }
        if (opts.title !== undefined && !opts.title.trim()) {
          throw new InvalidArgumentError('--title 不能为空');
        }
        const policy: MatterPolicyInput = {};
        if (opts.permissionMode) policy.defaultPermissionMode = opts.permissionMode;
        if (opts.clearPermissionMode) policy.defaultPermissionMode = null;
        if (opts.maxAutoRounds !== undefined) policy.defaultMaxAutoRounds = opts.maxAutoRounds;
        if (opts.callbackBatchWindow !== undefined) {
          policy.callbackBatchWindowMs = opts.callbackBatchWindow;
        }
        if (opts.stallTimeout !== undefined) {
          policy.defaultStallTimeoutMs = opts.stallTimeout;
        }
        if (opts.stallEscalationAlerts !== undefined) {
          policy.stallEscalationAlerts = opts.stallEscalationAlerts;
        }
        if (
          opts.title === undefined &&
          opts.status === undefined &&
          opts.parent === undefined &&
          opts.summary === undefined &&
          Object.keys(policy).length === 0
        ) {
          throw new InvalidArgumentError(
            '请至少指定一个更新项，例如 --title <text>、--status <active|archived>、--parent <matterId|root>、--permission-mode <mode> 或 --max-auto-rounds <n>。',
          );
        }
        output(
          await client().updateMatter(matterId, {
            ...(opts.title !== undefined && { title: opts.title.trim() }),
            ...(opts.status !== undefined && { status: opts.status }),
            ...(opts.parent !== undefined && {
              parentId: opts.parent === 'root' ? null : opts.parent,
            }),
            ...(opts.summary !== undefined && { summary: opts.summary }),
            ...(Object.keys(policy).length > 0 && { policy }),
          }),
        );
      },
    );
  matterCommand
    .command('reorder <matterIds...>')
    .description('按给定顺序持久化同级事项的固定展示位置')
    .action(async (matterIds: string[]) => output(await client().reorderMatters(matterIds)));
  matterCommand
    .command('show <matterId>')
    .alias('get')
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
    .description('更新事项会话索引及结构化交付回执')
    .addOption(new Option('--summary <text>', '简短摘要').conflicts('clearSummary'))
    .addOption(new Option('--tags <a,b>', '逗号分隔的标签').conflicts('clearTags'))
    .addOption(
      new Option('--state <state>', '工作状态（done 仅用于已完结成员，不可用于主控）').choices([
        ...matterSessionWorkStates,
      ]),
    )
    .addOption(new Option('--outcome <outcome>', '回执结论').choices([...deliveryReceiptOutcomes]))
    .option('--commit <sha>', '回执 commit SHA')
    .option('--branch <name>', '回执分支名')
    .option('--changed-files <n>', '回执变更文件数', (v) =>
      parseCliNonNegInt(v, '变更文件数', deliveryReceiptLimits.maxChangedFilesCount),
    )
    .addOption(
      new Option('--test-status <status>', '回执测试状态').choices([
        ...deliveryReceiptTestStatuses,
      ]),
    )
    .option('--test-summary <text>', '回执测试简短摘要')
    .option('--findings <spec>', '回执评审问题计数（如 p0=0,p1=1,p2=2）')
    .option('--artifact <spec...>', '回执产物路径（可用 path::note 附带简短说明，可重复）')
    .option('--next-action <text>', '回执建议下一步动作')
    .option('--delegation <id>', '可选精准绑定的未终态托管单 ID（配合回执参数）')
    .option('--clear-receipt', '清空结构化交付回执')
    .option('--clear-summary', '清空摘要及水位')
    .option('--clear-tags', '清空标签')
    .action(
      async (
        sessionId: string,
        opts: {
          summary?: string;
          tags?: string;
          state?: MatterSessionWorkState;
          outcome?: DeliveryReceiptOutcome;
          commit?: string;
          branch?: string;
          changedFiles?: number;
          testStatus?: DeliveryReceiptTestStatus;
          testSummary?: string;
          findings?: string;
          artifact?: string[];
          nextAction?: string;
          delegation?: string;
          clearReceipt?: boolean;
          clearSummary?: boolean;
          clearTags?: boolean;
        },
      ) => {
        const receipt = buildCliReceipt(opts);
        output(
          await client().updateMatterSessionIndex(sessionId, {
            summary: opts.clearSummary ? null : opts.summary,
            tags: opts.clearTags ? [] : opts.tags?.split(','),
            workState: opts.state,
            ...(opts.delegation && { delegationId: opts.delegation }),
            ...(receipt !== undefined && { receipt }),
          }),
        );
      },
    );
  matterCommand
    .command('dispatch <matterId>')
    .description('按分工派发事项子会话，支持分工预设、智能路由、约束包和只读引用')
    .option('--agent <agent>', '覆盖预设运行时，无可用预设和主控时必填')
    .requiredOption('--goal <text>', '子任务目标')
    .option('--cwd <dir>', '工作目录，无主控时默认当前目录')
    .addOption(new Option('--text <text>', '首条指令，默认使用目标').conflicts('stdin'))
    .option('--stdin', '从标准输入读取首条指令')
    .option('--acceptance <text>', '验收标准')
    .option(
      '--done-when <item>',
      '结构化验收清单条目（可重复传多次，最多 20 条）',
      collectRepeatableString,
    )
    .option(
      '--stall-timeout <ms|duration>',
      '覆盖该子任务无进展卡死巡检超时（如 10m、20m、600000、off/0）',
      parseCliStallTimeout,
    )
    .option(
      '--supervisor <sessionId>',
      '回调主控会话 ID（省略时自动绑定已绑定 PIER_SESSION_ID 或事项唯一主控）',
    )
    .addOption(new Option('--mode <mode>', dispatchModeHelp).choices([...dispatchModes]))
    .option('--target-delegation <id>', '审查关联的非审查托管单')
    .addOption(
      new Option(
        '--worktree <policy>',
        'Git 工作副本策略（开启自动代码副本隔离后，本机可写托管任务默认 auto，其余默认 none）',
      ).choices([...worktreePolicies]),
    )
    .option(
      '--branch <name>',
      '新建工作副本的语义分支名（如 feat/table-batch-import，服务端统一加 pier/ 前缀）',
    )
    .option('--base-branch <branch>', '新建工作副本的起点分支')
    .option('--no-delegate', '仅派发事项成员会话，不自动建立托管回调')
    .addOption(
      new Option('--role <role>', '下级主控优先用主控预设，未配置时按 --mode 选择')
        .choices([...matterSessionRoles])
        .default('member'),
    )
    .option(
      '--route-role <role>',
      '仅覆盖路由及上下文角色，默认跟随 --mode。权限由 --mode 决定',
      parseRouteRole,
    )
    .addOption(new Option('--risk <level>', '任务风险等级').choices([...routingRiskLevels]))
    .option('--needs <list>', '能力需求列表（逗号分隔，如 images）', parseRoutingNeeds)
    .option('--weekly-reserve <percent>', '周配额保留比例（0-100）', parseWeeklyReservePercent)
    .option('--require-fresh-quota', '要求新鲜配额读数才允许自动路由')
    .option('--allow-long-run', '允许长耗时模型路由')
    .option('--no-allow-long-run', '禁止长耗时模型路由')
    .option('--ref-memory <keys>', '只读引用当前事项共享记忆键（逗号分隔）')
    .option('--ref-session <ids>', '只读引用当前事项内会话 ID 的 note/receipt（逗号分隔）')
    .option('--no-context-pack', '禁用自动注入事项公共派发约束包')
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
    .option(
      '--max-auto-rounds <n>',
      `自动推进轮次上限（${maxRoundsRange}，默认继承事项配置）`,
      parseMaxAutoRounds,
    )
    .option('--request-id <uuid>', '幂等操作标识')
    .action(
      async (
        matterId: string,
        opts: ReplySettings & {
          mode?: DispatchMode;
          targetDelegation?: string;
          worktree?: WorktreePolicy;
          branch?: string;
          baseBranch?: string;
          agent?: string;
          goal: string;
          cwd?: string;
          text?: string;
          stdin?: boolean;
          acceptance?: string;
          doneWhen?: string[];
          stallTimeout?: number;
          supervisor?: string;
          delegate?: boolean;
          role: MatterSessionRole;
          routeRole?: string;
          risk?: RoutingRiskLevel;
          needs?: RoutingNeed[];
          weeklyReserve?: number;
          requireFreshQuota?: boolean;
          allowLongRun?: boolean;
          refMemory?: string;
          refSession?: string;
          contextPack?: boolean;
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
        const noDelegate = opts.delegate === false;
        const callerSessionId = process.env.PIER_SESSION_ID?.trim() || undefined;
        const supervisorSessionId = noDelegate ? undefined : (opts.supervisor ?? callerSessionId);
        const budget = buildCliRoutingBudget(opts);
        const refMemoryKeys = opts.refMemory
          ?.split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const refSessionIds = opts.refSession
          ?.split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const contextRefs =
          refMemoryKeys?.length || refSessionIds?.length
            ? {
                ...(refMemoryKeys?.length && { memoryKeys: refMemoryKeys }),
                ...(refSessionIds?.length && { sessionIds: refSessionIds }),
              }
            : undefined;
        console.error('operationId=' + requestId);
        const { receipt, delegation, worktree, collisionWarning } =
          await client().dispatchMatterSession({
            matterId,
            goal: opts.goal,
            mode: opts.mode,
            targetDelegationId: opts.targetDelegation,
            worktree: opts.worktree,
            ...(opts.branch && { branch: opts.branch }),
            baseBranch: opts.baseBranch,
            agent: opts.agent,
            cwd: opts.cwd ?? (noDelegate ? process.cwd() : undefined),
            text,
            ...(supervisorSessionId && { supervisorSessionId }),
            ...(callerSessionId && { callerSessionId }),
            ...(noDelegate && { delegate: false }),
            childRole: opts.role,
            ...(opts.routeRole && { role: opts.routeRole }),
            ...(opts.risk && { risk: opts.risk }),
            ...(opts.needs?.length && { needs: opts.needs }),
            ...(budget && { budget }),
            ...(opts.contextPack === false && { useContextPack: false }),
            ...(contextRefs && { contextRefs }),
            deviceId: opts.device,
            settings: { provider, model, effort, permissionMode },
            pierMcp: opts.mcp,
            acceptanceCriteria: opts.acceptance,
            ...(opts.doneWhen?.length && { doneWhen: opts.doneWhen }),
            ...(opts.stallTimeout !== undefined && { stallTimeoutMs: opts.stallTimeout }),
            maxAutoRounds: opts.maxAutoRounds,
            requestId,
          });
        output({ ...receipt, delegationId: delegation?.id, worktree, collisionWarning });
      },
    );
  matterCommand
    .command('assign <matterId> <sessionId>')
    .description(
      '将会话归入事项或切换角色（未归组默认成员仅归类；主控默认协作；跨事项移动主控须显式传 --role）',
    )
    .addOption(
      new Option('--role <role>', '角色：member 或 coordinator（跨事项移动主控时必填）').choices([
        ...matterSessionRoles,
      ]),
    )
    .addOption(
      new Option('--mode <mode>', '协作模式：organize（仅归类）或 collaborate（参与协作）').choices(
        [...matterContextModes],
      ),
    )
    .action(
      async (
        matterId: string,
        sessionId: string,
        opts: { role?: MatterSessionRole; mode?: MatterContextMode },
      ) =>
        output(
          await client().assignSessionMatter(matterId, {
            sessionId,
            ...(opts.role !== undefined && { role: opts.role }),
            ...(opts.mode !== undefined && { contextMode: opts.mode }),
          }),
        ),
    );
  matterCommand
    .command('unassign <sessionId>')
    .description('解除会话与事项的关联，默认取消该事项下未完成的托管任务')
    .option('--matter-id <id>', '目标事项，多关联时必填')
    .option('--keep-delegations', '保留原事项下未完结的托管单，不自动取消', false)
    .action(async (sessionId: string, opts: { keepDelegations?: boolean; matterId?: string }) =>
      output(
        await client().unassignSessionMatter(sessionId, {
          matterId: opts.matterId,
          ...(opts.keepDelegations && { cancelDelegations: false }),
        }),
      ),
    );
  const memoryCommand = matterCommand
    .command('memory [matterId]')
    .description('查看、写入或删除事项共享记忆（自动展示父级继承记忆）')
    .option('--set <key>', '写入或更新指定 key 的记忆')
    .option('--title <title>', '记忆标题（配合 --set）')
    .option('--content <text>', '记忆正文（配合 --set）')
    .option('--delete <key>', '删除指定 key 的记忆')
    .action(
      async (
        matterId: string | undefined,
        opts: { set?: string; title?: string; content?: string; delete?: string },
      ) => {
        if (!matterId) {
          throw new InvalidArgumentError(
            '请指定事项 ID（例如 `pier matter memory <matterId>` 或 `pier matter memory delete <matterId> <key>`）。',
          );
        }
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
  memoryCommand
    .command('delete <matterId> <key>')
    .description('删除事项指定 key 的共享记忆')
    .option('--json', '输出结构化 JSON', false)
    .action(async (matterId: string, key: string) =>
      output(await client().deleteMatterMemory(matterId, key)),
    );
  const pierClient = () => ctx.client() as PierClient;
  registerMatterOpsCli(matterCommand, client, output);
  registerGrantCli(matterCommand, client, output);
  registerDelegationCli(matterCommand, client, pierClient, output);
  registerHandoverCli(matterCommand, client, output);
  registerContextPackCli(matterCommand, client, output);
  registerNativeGroupsCli(matterCommand, client, output);
  registerDirectoryCli(matterCommand, pierClient, output);
  registerGlobalMemoryCli(matterCommand, pierClient, output);
  attachMatterJsonOption(matterCommand);
}
