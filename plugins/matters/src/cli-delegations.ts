import { randomUUID } from 'node:crypto';
import { type Command, InvalidArgumentError, Option } from 'commander';
import type { PierClient } from '@ai-pier/sdk';
import type { MattersClient } from './client.ts';
import {
  delegationStatuses,
  matterLimits,
  type DelegationStatus,
  type MatterDelegation,
} from './model.ts';
import { parseCliDoneWhenCheck, type DoneWhenItemUpdate } from './done-when.ts';
import { parseStallTimeoutDuration, stallWatchdogLimits } from './stall-watchdog.ts';

export function attachMatterJsonOption(root: Command): void {
  const walk = (cmd: Command) => {
    if (!cmd.options.some((opt) => opt.long === '--json')) {
      cmd.option('--json', '输出结构化 JSON');
    }
    for (const sub of cmd.commands) {
      walk(sub);
    }
  };
  walk(root);
  root.hook('preAction', (_thisCommand, actionCommand) => {
    if (actionCommand.optsWithGlobals().json && !actionCommand.opts().json) {
      actionCommand.setOptionValue('json', true);
    }
  });
}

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

export function collectRepeatableString(value: string, prev: string[] = []): string[] {
  return [...prev, value];
}

export function parseCliStallTimeout(value: string): number {
  try {
    const parsed = parseStallTimeoutDuration(value, { allowInherit: false });
    if (parsed === null) throw new Error('无效超时');
    return parsed;
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

export function parseCliStallTimeoutNullable(value: string): number | 'inherit' {
  try {
    const parsed = parseStallTimeoutDuration(value, { allowInherit: true });
    return parsed === null ? 'inherit' : parsed;
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

export function parseCliStallEscalationAlerts(value: string): number {
  const trimmed = value.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > stallWatchdogLimits.maxEscalationAlerts) {
    throw new InvalidArgumentError(
      `无进展升级阈值必须是 0 到 ${stallWatchdogLimits.maxEscalationAlerts} 的整数`,
    );
  }
  return parsed;
}

function collectCliDoneWhenChecks(
  value: string,
  prev: DoneWhenItemUpdate[] = [],
): DoneWhenItemUpdate[] {
  try {
    return [...prev, parseCliDoneWhenCheck(value)];
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

export function registerDelegationCli(
  matterCommand: Command,
  client: () => MattersClient,
  pierClient: () => PierClient,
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
      '--done-when <item>',
      '结构化验收清单条目（可重复传多次，最多 20 条）',
      collectRepeatableString,
    )
    .option(
      '--stall-timeout <ms|duration>',
      '无进展卡死巡检超时（如 10m、20m、600000、off/0）',
      parseCliStallTimeout,
    )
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
        opts: {
          goal: string;
          acceptance?: string;
          doneWhen?: string[];
          stallTimeout?: number;
          maxAutoRounds?: number;
        },
      ) =>
        output(
          await client().createDelegation({
            matterId,
            supervisorSessionId,
            childSessionId,
            goal: opts.goal,
            ...(opts.acceptance && { acceptanceCriteria: opts.acceptance }),
            ...(opts.doneWhen?.length && { doneWhen: opts.doneWhen }),
            ...(opts.stallTimeout !== undefined && { stallTimeoutMs: opts.stallTimeout }),
            ...(opts.maxAutoRounds !== undefined && { maxAutoRounds: opts.maxAutoRounds }),
          }),
        ),
    );
  matterCommand
    .command('delegations [matterId]')
    .description('列出事项托管单详情（可按事项 ID、状态、主控/子会话、仅未完结或 --stale 筛选）')
    .option(
      '--status <statuses>',
      `按状态筛选（逗号分隔，可选值：${delegationStatuses.join(', ')}）`,
    )
    .option('--supervisor <sessionId>', '按主控会话 ID 筛选')
    .option('--child <sessionId>', '按子会话 ID 筛选')
    .option('--open', '仅列出未完结（非 completed / cancelled）的托管单')
    .option('--stale', '仅筛查未完结且子会话/主控已消失或所在设备离线的陈旧僵尸托管单')
    .action(
      async (
        matterId: string | undefined,
        opts: {
          status?: string;
          supervisor?: string;
          child?: string;
          open?: boolean;
          stale?: boolean;
        },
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
        const onlyOpen = Boolean(opts.open || (opts.stale && !statuses?.length));
        const delegations = await client().listDelegations({
          ...(matterId && { matterId }),
          ...(statuses?.length && { status: statuses as DelegationStatus[] }),
          ...(opts.supervisor && { supervisorSessionId: opts.supervisor }),
          ...(opts.child && { childSessionId: opts.child }),
          ...(onlyOpen && { onlyOpen: true }),
        });
        if (!opts.stale) {
          output(delegations);
          return;
        }
        const api = pierClient();
        const [sessionList, workspace] = await Promise.all([
          api.list(),
          api.devices().catch(() => undefined),
        ]);
        const liveSessions = new Map(sessionList.sessions.map((s) => [s.id, s]));
        const deviceOnline = new Map((workspace?.devices ?? []).map((d) => [d.id, d.online]));
        const stale: Array<MatterDelegation & { staleReasons: string[] }> = [];
        for (const d of delegations) {
          if (d.status === 'completed' || d.status === 'cancelled') continue;
          const reasons: string[] = [];
          const child = liveSessions.get(d.childSessionId);
          if (!child) {
            reasons.push('child_session_missing');
          } else if (child.device && deviceOnline.get(child.device.id) === false) {
            reasons.push('child_device_offline');
          }
          if (
            d.deviceId &&
            deviceOnline.get(d.deviceId) === false &&
            !reasons.includes('child_device_offline')
          ) {
            reasons.push('child_device_offline');
          }
          const supervisor = liveSessions.get(d.supervisorSessionId);
          if (!supervisor) {
            reasons.push('supervisor_session_missing');
          } else if (supervisor.device && deviceOnline.get(supervisor.device.id) === false) {
            reasons.push('supervisor_device_offline');
          }
          if (reasons.length > 0) {
            stale.push({ ...d, staleReasons: reasons });
          }
        }
        output(stale);
      },
    );
  const delegationCommand = matterCommand
    .command('delegation [delegationId] [nestedId]')
    .description(
      '查询/更新/收口/删除/拍板指定托管单（无更新参数时只读查询 `pier matter delegation <id>`；支持 `--status completed`、`delegation resolve <id>`、`delegation delete <id>` 或 `delegation update <id>`）',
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
    .option('--done-when <item>', '替换结构化验收清单条目（可重复传多次）', collectRepeatableString)
    .option('--clear-done-when', '清空结构化验收清单')
    .option(
      '--check <id=status[::evidence]>',
      '逐条核销验收清单（如 dw-1=passed::单测通过，可重复）',
      collectCliDoneWhenChecks,
    )
    .option(
      '--stall-timeout <ms|duration|inherit>',
      '设置/覆盖无进展卡死巡检超时（支持 10m/600000/off/inherit）',
      parseCliStallTimeoutNullable,
    )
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
          doneWhen?: string[];
          clearDoneWhen?: boolean;
          check?: DoneWhenItemUpdate[];
          stallTimeout?: number | 'inherit';
          maxAutoRounds?: number;
          resetAutoRounds?: boolean;
          clearEscalation?: boolean;
        },
      ) => {
        if (!first) {
          throw new InvalidArgumentError(
            '请指定托管单 ID（例如只读查询 `pier matter delegation <id>`、更新 `pier matter delegation <id> --status completed`、拍板 `pier matter delegation resolve <id> --option 0` 或删除 `pier matter delegation delete <id>`）。',
          );
        }
        if ((opts.doneWhen?.length || opts.clearDoneWhen) && opts.check?.length) {
          throw new InvalidArgumentError('--done-when / --clear-done-when 不能与 --check 同时使用');
        }
        if (opts.doneWhen?.length && opts.clearDoneWhen) {
          throw new InvalidArgumentError('--done-when 与 --clear-done-when 不能同时使用');
        }
        const isUpdateAlias = first === 'update' && Boolean(second);
        const delegationId = isUpdateAlias ? second! : first;
        const patch = {
          ...(opts.status !== undefined && { status: opts.status }),
          ...(opts.summary !== undefined && { lastSummary: opts.summary }),
          ...(opts.supervisor !== undefined && { supervisorSessionId: opts.supervisor }),
          ...(opts.goal !== undefined && { goal: opts.goal }),
          ...(opts.acceptance !== undefined && { acceptanceCriteria: opts.acceptance }),
          ...(opts.doneWhen?.length && { doneWhen: opts.doneWhen }),
          ...(opts.clearDoneWhen && { doneWhen: null }),
          ...(opts.check?.length && { doneWhenUpdates: opts.check }),
          ...(opts.stallTimeout !== undefined && {
            stallTimeoutMs: opts.stallTimeout === 'inherit' ? null : opts.stallTimeout,
          }),
          ...(opts.maxAutoRounds !== undefined && { maxAutoRounds: opts.maxAutoRounds }),
          ...(opts.resetAutoRounds && { resetAutoRounds: true }),
          ...(opts.clearEscalation && { escalation: null }),
        };
        if (Object.keys(patch).length === 0) {
          if (isUpdateAlias) {
            throw new InvalidArgumentError(
              '请至少指定一个更新项，例如 `--status completed`、`--status cancelled`、`--status active` 或 `--summary "..."`。',
            );
          }
          const listed = await client().listDelegations();
          const current = listed.find((d) => d.id === delegationId);
          if (!current) {
            throw new InvalidArgumentError(`未找到指定的托管单：${delegationId}`);
          }
          output(current);
          return;
        }
        output(await client().updateDelegation(delegationId, patch));
      },
    );
  delegationCommand
    .command('delete <delegationId>')
    .description('永久删除指定的托管单记录')
    .action(async (delegationId: string) => {
      output(await client().deleteDelegation(delegationId));
    });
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
