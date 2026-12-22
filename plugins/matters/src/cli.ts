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
import { registerNativeGroupsCli } from './cli-native-groups.ts';
import {
  defaultMaxRoundsHint,
  maxRoundsRange,
  parseMaxAutoRounds,
  registerDelegationCli,
} from './cli-delegations.ts';
import {
  experimentalSettingsPatch,
  dispatchModes,
  worktreePolicies,
  type DispatchMode,
  type WorktreePolicy,
  intakeDecisions,
  intakeRouteSchema,
  matterDefaultPermissionModes,
  matterMemoryKeyPattern,
  matterSessionRoles,
  matterSessionWorkStates,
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
    .command('roots <matterId>')
    .description('查看、绑定或移除本机项目目录')
    .addOption(new Option('--add <path>', '绑定本机绝对路径').conflicts('remove'))
    .option('--remove <rootKey>', '移除目录关联')
    .action(async (id: string, opts: { add?: string; remove?: string }) => {
      if (opts.add) output(await client().addProjectRoot(id, opts.add));
      else if (opts.remove) output(await client().removeProjectRoot(id, opts.remove));
      else output(await client().listProjectRoots(id));
    });
  const intake = matterCommand.command('intake').description('查询或决定新会话自动归组');
  intake
    .command('candidates <intakeId>')
    .action(async (id: string) => output(await client().intakeCandidates(id)));
  intake
    .command('show <sessionId>')
    .action(async (id: string) => output(await client().getSessionIntake(id)));
  intake
    .command('undo <sessionId>')
    .action(async (id: string) => output(await client().undoIntake(id)));
  intake
    .command('route <intakeId>')
    .addOption(
      new Option('--decision <decision>').choices([...intakeDecisions]).makeOptionMandatory(),
    )
    .option('--matter-id <id>', '目标事项')
    .option('--matter-ids <ids...>', '候选事项')
    .option('--parent-id <id>', '父项目事项')
    .option('--duplicate-session-id <id>', '重复任务的活跃会话')
    .option('--title <text>', '需求名称')
    .option('--goal <text>', '需求目标')
    .option('--reason <text>', '建议原因')
    .option('--project-paths <paths...>', '附加项目目录绝对路径')
    .action(async (id: string, opts: unknown) =>
      output(await client().routeIntake(id, intakeRouteSchema.parse(opts))),
    );
  matterCommand
    .command('settings')
    .description('读取或更新事项实验设置（仅管理员）')
    .addOption(new Option('--experimental <mode>', '实验功能总开关').choices(['on', 'off']))
    .addOption(new Option('--auto-group <mode>', '自动归组').choices(['on', 'off']))
    .addOption(new Option('--auto-worktree <mode>', '自动代码副本').choices(['on', 'off']))
    .option('--set <json>', '部分更新实验设置，可传 rolePrompts 和 dispatchProfiles')
    .option(
      '--role-prompts <json>',
      '按角色更新 coordinator / work / plan / review 行为提示词，空串恢复默认',
    )
    .action(
      async (opts: {
        experimental?: string;
        autoGroup?: string;
        autoWorktree?: string;
        set?: string;
        rolePrompts?: string;
      }) => {
        const patch = experimentalSettingsPatch.parse(
          opts.set === undefined ? {} : JSON.parse(opts.set),
        );
        if (opts.rolePrompts !== undefined) {
          const { rolePrompts } = experimentalSettingsPatch.parse({
            rolePrompts: JSON.parse(opts.rolePrompts),
          });
          patch.rolePrompts = { ...patch.rolePrompts, ...rolePrompts };
        }
        if (opts.experimental) patch.enabled = opts.experimental === 'on';
        if (opts.autoGroup) patch.autoGroupEnabled = opts.autoGroup === 'on';
        if (opts.autoWorktree) patch.autoWorktreeEnabled = opts.autoWorktree === 'on';
        output(
          Object.keys(patch).length
            ? await client().updateExperimentalSettings(patch)
            : await client().getExperimentalSettings(),
        );
      },
    );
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
    .option('--max-auto-rounds <n>', defaultMaxRoundsHint, parseMaxAutoRounds)
    .option(
      '--callback-batch-window <ms>',
      '并行回调短窗合批毫秒数（0-60000，默认 0）',
      parseCallbackBatchWindowMs,
    )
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
          callbackBatchWindow?: number;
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
          ...(opts.callbackBatchWindow !== undefined && {
            callbackBatchWindowMs: opts.callbackBatchWindow,
          }),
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
    .option('--max-auto-rounds <n>', defaultMaxRoundsHint, parseMaxAutoRounds)
    .option(
      '--callback-batch-window <ms>',
      '并行回调短窗合批毫秒数（0-60000，默认 0）',
      parseCallbackBatchWindowMs,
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
              ...(opts.autoWake === false && { autoWakeSupervisors: false }),
              ...(opts.permissionMode && { defaultPermissionMode: opts.permissionMode }),
            },
          }),
        ),
    );
  matterCommand
    .command('update <matterId>')
    .description('更新已有事项的上级事项、默认权限策略、自动推进轮次、合批窗口等字段')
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
    .option('--summary <text>', '更新事项背景与目标说明')
    .action(
      async (
        matterId: string,
        opts: {
          parent?: string;
          permissionMode?: MatterDefaultPermissionMode;
          clearPermissionMode?: boolean;
          maxAutoRounds?: number;
          callbackBatchWindow?: number;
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
        if (opts.maxAutoRounds !== undefined) policy.defaultMaxAutoRounds = opts.maxAutoRounds;
        if (opts.callbackBatchWindow !== undefined) {
          policy.callbackBatchWindowMs = opts.callbackBatchWindow;
        }
        if (
          opts.parent === undefined &&
          opts.summary === undefined &&
          Object.keys(policy).length === 0
        ) {
          throw new InvalidArgumentError(
            '请至少指定一个更新项，例如 --parent <matterId|root>、--permission-mode <mode>、--max-auto-rounds <n> 或 --callback-batch-window <ms>。',
          );
        }
        output(
          await client().updateMatter(matterId, {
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
    .description('更新事项会话索引及结构化交付回执')
    .addOption(new Option('--summary <text>', '简短摘要').conflicts('clearSummary'))
    .addOption(new Option('--tags <a,b>', '逗号分隔的标签').conflicts('clearTags'))
    .addOption(new Option('--state <state>', '工作状态').choices([...matterSessionWorkStates]))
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
    .description('派发正式事项子会话，默认继承主控配置并支持路由/约束包/只读引用')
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
    .addOption(new Option('--mode <mode>', '执行、只读方案或只读审查').choices([...dispatchModes]))
    .option('--target-delegation <id>', '审查关联的执行或方案托管单')
    .addOption(new Option('--worktree <policy>', 'Git 工作副本策略').choices([...worktreePolicies]))
    .option('--base-branch <branch>', '新建工作副本的起点分支')
    .option('--no-delegate', '仅派发事项成员会话，不自动建立托管回调')
    .addOption(
      new Option('--role <role>', '子会话角色').choices([...matterSessionRoles]).default('member'),
    )
    .option(
      '--route-role <role>',
      '路由任务角色（如 work/review/debug/research/architecture/plan/triage/fast/visual）',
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
          baseBranch?: string;
          agent?: string;
          goal: string;
          cwd?: string;
          text?: string;
          stdin?: boolean;
          acceptance?: string;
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
            maxAutoRounds: opts.maxAutoRounds,
            requestId,
          });
        output({ ...receipt, delegationId: delegation?.id, worktree, collisionWarning });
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
  registerDelegationCli(matterCommand, client, output);
  registerHandoverCli(matterCommand, client, output);
  registerContextPackCli(matterCommand, client, output);
  registerNativeGroupsCli(matterCommand, client, output);
}
