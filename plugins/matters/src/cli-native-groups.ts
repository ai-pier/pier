import { type Command, InvalidArgumentError } from 'commander';
import { agentIdPattern } from '@ai-pier/core';
import type { MattersClient } from './client.ts';
import { MAX_HABIT_HISTORY_SESSIONS } from './habit-learning.ts';

function parseMaxSessions(value: string): number {
  const trimmed = value.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_HABIT_HISTORY_SESSIONS) {
    throw new InvalidArgumentError(
      `--max-sessions 必须是 1 到 ${MAX_HABIT_HISTORY_SESSIONS} 的整数`,
    );
  }
  return parsed;
}

function collectList(value: string, previous: string[]): string[] {
  previous.push(value);
  return previous;
}

export function registerNativeGroupsCli(
  matterCommand: Command,
  client: () => MattersClient,
  output: (data: unknown) => void,
) {
  matterCommand
    .command('groups')
    .description('只读探测 Codex 等本地运行时分组（及可选未归属目录候选）')
    .option('--include-directories', '额外按未归属会话的项目目录聚合候选分组', false)
    .option('--agent <agent>', '按运行时筛选（例如 codex）')
    .option('--json', '输出结构化 JSON', false)
    .action(async (opts: { includeDirectories?: boolean; agent?: string; json?: boolean }) => {
      if (opts.agent && !agentIdPattern.test(opts.agent)) {
        throw new InvalidArgumentError('无效的运行时 ID');
      }
      const res = await client().listNativeGroups({
        includeDirectories: Boolean(opts.includeDirectories),
        ...(opts.agent && { agent: opts.agent }),
      });
      if (opts.json) {
        output(res);
        return;
      }
      if (res.groups.length === 0) {
        console.log('未发现可导入的本地分组。');
        return;
      }
      for (const group of res.groups) {
        const imported = group.alreadyImportedMatterId
          ? ` [已导入:${group.alreadyImportedMatterId}]`
          : '';
        console.log(
          `${group.groupKey} | ${group.name} (${group.agent}/${group.kind}/${group.source}) | 会话 ${group.sessionCount} · 未归属 ${group.unassignedCount}${imported}`,
        );
      }
    });

  matterCommand
    .command('import-groups')
    .description('幂等导入本地分组为预建事项，并可选拉起历史习惯学习主控')
    .option('--group <key>', '指定要导入的分组 groupKey（可重复传多次）', collectList, [])
    .option('--all-native', '导入全部探测到的原生分组', false)
    .option('--include-directories', '允许匹配项目目录聚合候选分组', false)
    .option('--reassign', '允许改绑已归属其它事项的会话（默认不抢占）', false)
    .option('--learn-habits', '为导入事项拉起独立的历史习惯学习主控（默认关闭）', false)
    .option('--agent <agent>', '按运行时筛选来源分组')
    .option('--coordinator-agent <agent>', '指定习惯学习主控运行时')
    .option('--coordinator-model <model>', '指定习惯学习主控模型')
    .option('--coordinator-effort <effort>', '指定习惯学习主控思考档位')
    .option(
      '--max-sessions <n>',
      `习惯学习采样最近历史会话数（1-${MAX_HABIT_HISTORY_SESSIONS}，默认 12）`,
      parseMaxSessions,
    )
    .option('--dry-run', '仅预览导入结果，不写入事项库', false)
    .option('--json', '输出结构化 JSON', false)
    .action(
      async (opts: {
        group: string[];
        allNative?: boolean;
        includeDirectories?: boolean;
        reassign?: boolean;
        learnHabits?: boolean;
        agent?: string;
        coordinatorAgent?: string;
        coordinatorModel?: string;
        coordinatorEffort?: string;
        maxSessions?: number;
        dryRun?: boolean;
        json?: boolean;
      }) => {
        if (!opts.allNative && opts.group.length === 0) {
          throw new InvalidArgumentError('请至少传入一个 --group <key> 或指定 --all-native');
        }
        if (opts.agent && !agentIdPattern.test(opts.agent)) {
          throw new InvalidArgumentError('无效的 --agent 运行时 ID');
        }
        if (opts.coordinatorAgent && !agentIdPattern.test(opts.coordinatorAgent)) {
          throw new InvalidArgumentError('无效的 --coordinator-agent 运行时 ID');
        }
        const res = await client().importNativeGroups({
          ...(opts.group.length > 0 && { groupKeys: opts.group }),
          ...(opts.allNative && { allNative: true }),
          ...(opts.includeDirectories && { includeDirectories: true }),
          ...(opts.reassign && { reassign: true }),
          ...(opts.learnHabits && { learnHabits: true }),
          ...(opts.agent && { agent: opts.agent }),
          ...(opts.coordinatorAgent && { coordinatorAgent: opts.coordinatorAgent }),
          ...(opts.coordinatorModel && { coordinatorModel: opts.coordinatorModel }),
          ...(opts.coordinatorEffort && { coordinatorEffort: opts.coordinatorEffort }),
          ...(opts.maxSessions !== undefined && { maxHistorySessions: opts.maxSessions }),
          ...(opts.dryRun && { dryRun: true }),
        });
        if (opts.json) {
          output(res);
          return;
        }
        const prefix = res.dryRun ? '[预览] ' : '';
        console.log(
          `${prefix}新建事项 ${res.createdMatters}、复用事项 ${res.reusedMatters}、纳管会话 ${res.assignedSessions}、跳过 ${res.skippedSessions}、启动习惯学习主控 ${res.startedHabitLearners}`,
        );
      },
    );

  matterCommand
    .command('learn-habits <matterId>')
    .description('为已有事项启动独立的历史习惯学习主控会话')
    .option('--agent <agent>', '指定主控运行时')
    .option('--model <model>', '指定主控模型')
    .option('--effort <effort>', '指定主控思考档位')
    .option(
      '--max-sessions <n>',
      `采样最近历史会话数（1-${MAX_HABIT_HISTORY_SESSIONS}，默认 12）`,
      parseMaxSessions,
    )
    .option('--json', '输出结构化 JSON', false)
    .action(
      async (
        matterId: string,
        opts: {
          agent?: string;
          model?: string;
          effort?: string;
          maxSessions?: number;
          json?: boolean;
        },
      ) => {
        if (opts.agent && !agentIdPattern.test(opts.agent)) {
          throw new InvalidArgumentError('无效的 --agent 运行时 ID');
        }
        const res = await client().learnMatterHabits(matterId, {
          ...(opts.agent && { agent: opts.agent }),
          ...(opts.model && { model: opts.model }),
          ...(opts.effort && { effort: opts.effort }),
          ...(opts.maxSessions !== undefined && { maxHistorySessions: opts.maxSessions }),
        });
        if (opts.json) {
          output(res);
          return;
        }
        if (res.status === 'started') {
          console.log(
            `已启动历史习惯学习主控：${res.coordinatorSessionId ?? '(pending)'}（采样 ${res.sampledSessionCount} 条会话）`,
          );
        } else {
          console.log(res.message ?? `未启动：${res.status}`);
        }
      },
    );
}
