import { InvalidArgumentError } from 'commander';
import type { CliContext } from './cli.ts';

function parseOptionalInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new InvalidArgumentError(`${flag} 必须是非负整数`);
  }
  return parsed;
}

function requireNonEmpty(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new InvalidArgumentError(`${label} 不能为空`);
  return trimmed;
}

export function registerSessionGroupsCommands(cli: CliContext): void {
  const { program, client, output } = cli;

  const groupCmd = program
    .command('group')
    .description('管理多模型/多 Harness 逻辑会话组（列举、建组、加成员、切换与解绑）');

  groupCmd
    .command('list')
    .description('列出当前可见的逻辑会话组')
    .action(async () => {
      output(await client().listSessionGroups());
    });

  groupCmd
    .command('show <groupId>')
    .description('查看指定逻辑会话组详情与交接历史')
    .action(async (groupId: string) => {
      output(await client().getSessionGroup(requireNonEmpty(groupId, '<groupId>')));
    });

  groupCmd
    .command('create <sourceSessionId>')
    .description('基于源会话创建一个逻辑会话组（支持关联已有会话或拉起新成员）')
    .option('--target <sessionId>', '关联模式：指定目标会话 ID')
    .option('--agent <agent>', '新建模式：指定新成员 Agent（如 codex / claude）')
    .option('--provider <provider>', '新建模式：指定模型通道 ID')
    .option('--model <model>', '新建模式：指定模型名称')
    .option('--effort <effort>', '新建模式：指定推理强度')
    .option('--cwd <dir>', '新建模式：指定工作目录')
    .option('--text <text>', '新建模式：指定首轮提示词')
    .option('--request-id <id>', '新建模式：指定幂等请求 ID')
    .option('--title <title>', '可选：自定义会话组标题')
    .option('--activate', '创建后立即将新成员设为当前活跃会话')
    .option('--reason <reason>', '可选：记录本次建组原因')
    .action(
      async (
        sourceSessionId: string,
        opts: {
          target?: string;
          agent?: string;
          provider?: string;
          model?: string;
          effort?: string;
          cwd?: string;
          text?: string;
          requestId?: string;
          title?: string;
          activate?: boolean;
          reason?: string;
        },
      ) => {
        const source = requireNonEmpty(sourceSessionId, '<sourceSessionId>');
        const target = opts.target?.trim();
        const agent = opts.agent?.trim();
        if (target && agent) {
          throw new InvalidArgumentError('不能同时指定 --target（关联模式）和 --agent（新建模式）');
        }
        if (!target && !agent) {
          throw new InvalidArgumentError('请指定 --target <sessionId> 或 --agent <agent>');
        }
        const result = await client().createSessionGroup({
          mode: target ? 'link' : 'spawn',
          sourceSessionId: source,
          ...(target ? { targetSessionId: target } : {}),
          ...(agent
            ? {
                spawn: {
                  agent,
                  ...(opts.provider && { provider: opts.provider }),
                  ...(opts.model && { model: opts.model }),
                  ...(opts.effort && { effort: opts.effort }),
                  ...(opts.cwd && { cwd: opts.cwd }),
                  ...(opts.text && { text: opts.text }),
                  ...(opts.requestId && { requestId: opts.requestId }),
                },
              }
            : {}),
          ...(opts.title !== undefined && { title: opts.title }),
          ...(opts.activate !== undefined && { activate: opts.activate }),
          ...(opts.reason !== undefined && { reason: opts.reason }),
        });
        output(result);
      },
    );

  groupCmd
    .command('add <groupId>')
    .description('向现有逻辑会话组添加成员（支持关联已有会话或拉起新成员）')
    .option('--session <sessionId>', '关联模式：要加入组的已有会话 ID')
    .option('--source <sessionId>', '新建模式：作为上下文来源的组成员会话 ID')
    .option('--agent <agent>', '新建模式：指定新成员 Agent')
    .option('--provider <provider>', '新建模式：指定模型通道 ID')
    .option('--model <model>', '新建模式：指定模型名称')
    .option('--effort <effort>', '新建模式：指定推理强度')
    .option('--cwd <dir>', '新建模式：指定工作目录')
    .option('--text <text>', '新建模式：指定首轮提示词')
    .option('--request-id <id>', '新建模式：指定幂等请求 ID')
    .option('--activate', '加入后立即将该成员设为当前活跃会话')
    .option('--reason <reason>', '可选：记录本次加成员原因')
    .action(
      async (
        groupId: string,
        opts: {
          session?: string;
          source?: string;
          agent?: string;
          provider?: string;
          model?: string;
          effort?: string;
          cwd?: string;
          text?: string;
          requestId?: string;
          activate?: boolean;
          reason?: string;
        },
      ) => {
        const id = requireNonEmpty(groupId, '<groupId>');
        const session = opts.session?.trim();
        const agent = opts.agent?.trim();
        if (session && agent) {
          throw new InvalidArgumentError(
            '不能同时指定 --session（关联模式）和 --agent（新建模式）',
          );
        }
        if (!session && !agent) {
          throw new InvalidArgumentError('请指定 --session <sessionId> 或 --agent <agent>');
        }
        const result = await client().addSessionGroupMember(id, {
          mode: session ? 'link' : 'spawn',
          ...(session ? { sessionId: session } : {}),
          ...(opts.source ? { sourceSessionId: opts.source.trim() } : {}),
          ...(agent
            ? {
                spawn: {
                  agent,
                  ...(opts.provider && { provider: opts.provider }),
                  ...(opts.model && { model: opts.model }),
                  ...(opts.effort && { effort: opts.effort }),
                  ...(opts.cwd && { cwd: opts.cwd }),
                  ...(opts.text && { text: opts.text }),
                  ...(opts.requestId && { requestId: opts.requestId }),
                },
              }
            : {}),
          ...(opts.activate !== undefined && { activate: opts.activate }),
          ...(opts.reason !== undefined && { reason: opts.reason }),
        });
        output(result);
      },
    );

  groupCmd
    .command('switch <groupId> <toSessionId>')
    .description('切换逻辑会话组当前活跃成员（支持 CAS 与交接上下文注入控制）')
    .option('--expected-active <sessionId>', '乐观锁：期望的当前活跃成员 ID')
    .option('--expected-revision <n>', '乐观锁：期望的当前组版本号')
    .option('--reason <reason>', '可选：记录切换原因')
    .option('--request-id <id>', '可选：幂等请求 ID')
    .option('--no-handoff-context', '不向目标成员注入交接上下文')
    .action(
      async (
        groupId: string,
        toSessionId: string,
        opts: {
          expectedActive?: string;
          expectedRevision?: string;
          reason?: string;
          requestId?: string;
          handoffContext?: boolean;
        },
      ) => {
        const expectedRevision = parseOptionalInt(opts.expectedRevision, '--expected-revision');
        const result = await client().switchSessionGroup(requireNonEmpty(groupId, '<groupId>'), {
          toSessionId: requireNonEmpty(toSessionId, '<toSessionId>'),
          ...(opts.expectedActive && { expectedActiveSessionId: opts.expectedActive.trim() }),
          ...(expectedRevision !== undefined && { expectedRevision }),
          ...(opts.reason !== undefined && { reason: opts.reason }),
          ...(opts.requestId !== undefined && { requestId: opts.requestId }),
          ...(opts.handoffContext === false && { injectHandoffContext: false }),
        });
        output(result);
      },
    );

  groupCmd
    .command('detach <groupId> <sessionId>')
    .description('将指定成员从逻辑会话组解绑（剩 1 个成员时自动解散组）')
    .option('--expected-revision <n>', '乐观锁：期望的当前组版本号')
    .option('--promote <sessionId>', '当解绑当前活跃成员时指定接任活跃成员 ID')
    .option('--strict-promote', '当指定接任成员不可用时严格拒绝')
    .option('--reason <reason>', '可选：记录解绑原因')
    .action(
      async (
        groupId: string,
        sessionId: string,
        opts: {
          expectedRevision?: string;
          promote?: string;
          strictPromote?: boolean;
          reason?: string;
        },
      ) => {
        const expectedRevision = parseOptionalInt(opts.expectedRevision, '--expected-revision');
        const result = await client().detachSessionGroupMember(
          requireNonEmpty(groupId, '<groupId>'),
          requireNonEmpty(sessionId, '<sessionId>'),
          {
            ...(expectedRevision !== undefined && { expectedRevision }),
            ...(opts.promote && { promoteSessionId: opts.promote.trim() }),
            ...(opts.strictPromote && { strictPromote: true }),
            ...(opts.reason !== undefined && { reason: opts.reason }),
          },
        );
        output(result);
      },
    );
}
