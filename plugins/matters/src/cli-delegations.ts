import { randomUUID } from 'node:crypto';
import { type Command, InvalidArgumentError, Option } from 'commander';
import type { MattersClient } from './client.ts';
import { delegationStatuses, matterLimits, type DelegationStatus } from './model.ts';

function parseOptionIndex(value: string): number {
  const trimmed = value.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 0 || parsed >= matterLimits.maxEscalationOptions) {
    throw new InvalidArgumentError(
      `--option 必须是 0 到 ${matterLimits.maxEscalationOptions - 1} 之间的整数索引`,
    );
  }
  return parsed;
}

function parseEscalationRevision(value: string): number {
  const trimmed = value.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new InvalidArgumentError('--revision 必须是非负整数');
  }
  return parsed;
}

export const maxRoundsRange = `0-${matterLimits.maxAutoRounds}`;
export const defaultMaxRoundsHint = `默认自动推进打回上限（${maxRoundsRange}，默认 ${matterLimits.defaultMaxAutoRounds}）`;

export function parseMaxAutoRounds(value: string): number {
  const trimmed = value.trim();
  const rounds = /^-?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(rounds) || rounds < 0 || rounds > matterLimits.maxAutoRounds) {
    throw new InvalidArgumentError(
      `自动推进轮次上限必须是 0 到 ${matterLimits.maxAutoRounds} 的整数`,
    );
  }
  return rounds;
}

export function registerDelegationCli(
  matterCommand: Command,
  client: () => MattersClient,
  output: (value: unknown) => void,
) {
  matterCommand
    .command('cancel <delegationId>')
    .description('取消托管并清理没有改动的独立工作副本')
    .action(async (id: string) => output(await client().cancelDelegation(id)));
  matterCommand
    .command('cleanup <delegationId>')
    .description('确认工作副本干净且已合入后删除副本与分支')
    .option('--target-branch <branch>', '合入目标分支，默认使用基线分支')
    .action(async (id: string, opts: { targetBranch?: string }) =>
      output(await client().cleanupDelegationWorktree(id, opts)),
    );
  matterCommand
    .command('takeover <delegationId>')
    .description('人工接管子会话并暂停自动回调')
    .action(async (id: string) => output(await client().takeoverDelegation(id)));
  matterCommand
    .command('resume <delegationId>')
    .description('恢复托管并核对最新子会话产出')
    .action(async (id: string) => output(await client().resumeDelegation(id)));
  matterCommand
    .command('delegate <matterId> <supervisorSessionId> <childSessionId>')
    .description('建立递归托管关系（支持多主会话与多层主控托管主控）')
    .requiredOption('--goal <text>', '子任务目标')
    .option('--acceptance <text>', '验收标准')
    .option(
      '--max-auto-rounds <n>',
      `自动推进轮次上限（${maxRoundsRange}，默认继承事项配置）`,
      parseMaxAutoRounds,
    )
    .action(
      async (
        matterId: string,
        supervisorSessionId: string,
        childSessionId: string,
        opts: { goal: string; acceptance?: string; maxAutoRounds?: number },
      ) =>
        output(
          await client().createDelegation({
            matterId,
            supervisorSessionId,
            childSessionId,
            goal: opts.goal,
            ...(opts.acceptance && { acceptanceCriteria: opts.acceptance }),
            ...(opts.maxAutoRounds !== undefined && { maxAutoRounds: opts.maxAutoRounds }),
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
  const delegationCommand = matterCommand
    .command('delegation [delegationId] [nestedId]')
    .description(
      '查询/更新/收口/拍板指定托管单（支持 `pier matter delegation <id> --status completed`、`delegation resolve <id>` 或 `delegation update <id>`）',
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
    .option(
      '--max-auto-rounds <n>',
      `更新自动推进轮次上限（${maxRoundsRange}）`,
      parseMaxAutoRounds,
    )
    .option('--reset-auto-rounds', '重置自动推进计数')
    .option('--clear-escalation', '清除当前人工升级记录')
    .action(
      async (
        first: string | undefined,
        second: string | undefined,
        opts: {
          status?: DelegationStatus;
          summary?: string;
          supervisor?: string;
          goal?: string;
          acceptance?: string;
          maxAutoRounds?: number;
          resetAutoRounds?: boolean;
          clearEscalation?: boolean;
        },
      ) => {
        if (!first) {
          throw new InvalidArgumentError(
            '请指定托管单 ID（例如 `pier matter delegation <id> --status completed` 或 `pier matter delegation resolve <id> --option 0`）。',
          );
        }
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
  delegationCommand
    .command('resolve <delegationId>')
    .description('服务端原子拍板处理 needs-human 升级托管单（支持建议方案索引或自定义意见）')
    .option('--option <index>', '结构化建议方案索引（0-based，与 --note 二选一）', parseOptionIndex)
    .option('--note <text>', '自定义人工拍板意见（与 --option 二选一）')
    .addOption(
      new Option('--target <target>', '拍板结果投递目标会话')
        .choices(['child', 'supervisor'])
        .default('child'),
    )
    .option(
      '--revision <n>',
      '可选升级版本号 escalationRevision（省略时自动查询当前托管单版本号）',
      parseEscalationRevision,
    )
    .option('--request-id <uuid>', '可选幂等请求标识')
    .option('--json', '输出结构化 JSON', false)
    .action(
      async (
        delegationId: string,
        opts: {
          option?: number;
          note?: string;
          target: 'child' | 'supervisor';
          revision?: number;
          requestId?: string;
          json?: boolean;
        },
      ) => {
        const hasOption = opts.option !== undefined;
        const hasNote = opts.note !== undefined;
        if (hasOption === hasNote) {
          throw new InvalidArgumentError('--option 与 --note 必须且只能传一个');
        }
        if (hasNote && !opts.note!.trim()) {
          throw new InvalidArgumentError('--note 不能为空');
        }
        let escalationRevision = opts.revision;
        if (escalationRevision === undefined) {
          const listed = await client().listDelegations();
          const current = listed.find((d) => d.id === delegationId);
          if (!current) {
            throw new InvalidArgumentError(`未找到指定的托管单：${delegationId}`);
          }
          escalationRevision = current.escalationRevision;
        }
        const requestId = opts.requestId ?? randomUUID();
        console.error('operationId=' + requestId);
        output(
          await client().resolveDelegationEscalation(delegationId, {
            requestId,
            escalationRevision,
            target: opts.target,
            ...(hasOption ? { optionIndex: opts.option } : { customText: opts.note!.trim() }),
          }),
        );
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
