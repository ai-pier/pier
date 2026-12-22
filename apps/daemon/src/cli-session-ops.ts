import { randomUUID } from 'node:crypto';
import { InvalidArgumentError, Option } from 'commander';
import type {
  Approval,
  AttentionItem,
  AttentionSnapshot,
  Decision,
  PendingQuestion,
  PermissionMode,
  QuestionResponse,
} from '@ai-pier/core';
import type { CliContext } from './cli.ts';

type UuidString = `${string}-${string}-${string}-${string}-${string}`;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APPROVAL_DECISIONS: readonly Decision[] = ['accept', 'always', 'decline'];

function parseRequestId(raw?: string): UuidString {
  if (raw === undefined) return randomUUID();
  const trimmed = raw.trim();
  if (!UUID_PATTERN.test(trimmed)) {
    throw new InvalidArgumentError('--request-id 必须是合法的 UUID');
  }
  return trimmed as UuidString;
}

function parseAnswersJson(raw: string): Record<string, string[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new InvalidArgumentError(
      `--answers-json 不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidArgumentError('--answers-json 必须是 JSON 对象（形如 {"q1":["yes"]}）');
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) {
    throw new InvalidArgumentError('--answers-json 不能为空对象');
  }
  const out: Record<string, string[]> = {};
  for (const [key, value] of entries) {
    const cleanKey = key.trim();
    if (!cleanKey) {
      throw new InvalidArgumentError('--answers-json 中包含空的问题字段 ID');
    }
    if (typeof value === 'string') {
      if (!value.trim()) {
        throw new InvalidArgumentError(`--answers-json 字段 "${cleanKey}" 的回答不能为空字符串`);
      }
      out[cleanKey] = [value];
      continue;
    }
    if (!Array.isArray(value) || value.length === 0) {
      throw new InvalidArgumentError(
        `--answers-json 字段 "${cleanKey}" 必须是非空字符串或非空字符串数组`,
      );
    }
    const normalized: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new InvalidArgumentError(
          `--answers-json 字段 "${cleanKey}" 的数组元素必须是非空字符串`,
        );
      }
      normalized.push(item);
    }
    out[cleanKey] = normalized;
  }
  return out;
}

function selectQuestionFieldId(
  question: PendingQuestion['questions'][number],
  answer: string,
): string {
  if (
    question.customId &&
    question.allowCustom &&
    question.options?.length &&
    !question.options.some((opt) => opt.value === answer)
  ) {
    return question.customId;
  }
  return question.id;
}

function formatApprovalsText(
  sessionId: string,
  approvals: readonly Approval[],
  pendingQuestions: readonly PendingQuestion[] | undefined,
  staleApproval?: { at: string },
): string {
  const lines: string[] = [];
  if (approvals.length === 0) {
    lines.push(`No pending approvals for session ${sessionId}.`);
  } else {
    lines.push(`Pending approvals (${approvals.length}) for ${sessionId}:`);
    for (const item of approvals) {
      const choices = item.choices.length ? item.choices.join(' | ') : 'none';
      const outcome = item.outcome ? ` [outcome=${item.outcome}]` : '';
      lines.push(`  - ${item.key}: ${item.title}${outcome}`);
      if (item.description) lines.push(`    ${item.description}`);
      lines.push(`    choices: ${choices}`);
    }
  }
  if (staleApproval) {
    lines.push(`Stale approval recorded at ${staleApproval.at}.`);
  }
  if (pendingQuestions?.length) {
    lines.push(`Pending questions (${pendingQuestions.length}):`);
    for (const pq of pendingQuestions) {
      const ids = pq.questions.map((q) => q.id).join(', ');
      lines.push(`  - ${pq.key} (skip=${pq.skip}, items=[${ids}])`);
      for (const q of pq.questions) {
        lines.push(`      ${q.id}: ${q.title}`);
      }
    }
  }
  return lines.join('\n');
}

function formatPermissionModesText(sessionId: string, modes: readonly PermissionMode[]): string {
  if (modes.length === 0) return `No permission modes reported for session ${sessionId}.`;
  const lines = [`Permission modes for ${sessionId}:`];
  for (const mode of modes) {
    const flags: string[] = [];
    if (mode.isDefault) flags.push('default');
    if (mode.requiresConfirmation) flags.push('requires-confirmation');
    const suffix = flags.length ? ` (${flags.join(', ')})` : '';
    lines.push(`  - ${mode.id}${suffix}: ${mode.label} — ${mode.description}`);
  }
  return lines.join('\n');
}

function formatAttentionText(snapshot: AttentionSnapshot): string {
  if (snapshot.items.length === 0) {
    const dismissedCount = Object.keys(snapshot.dismissals).length;
    return dismissedCount > 0
      ? `No active attention items (${dismissedCount} dismissed).`
      : 'No active attention items.';
  }
  const lines = [`Attention items (${snapshot.total}) as of ${snapshot.generatedAt}:`];
  for (const item of snapshot.items) {
    lines.push(formatAttentionItemLine(item));
  }
  return lines.join('\n');
}

function formatAttentionItemLine(item: AttentionItem): string {
  const target = item.sessionId ? ` session=${item.sessionId}` : '';
  const summary = item.summary ? ` — ${item.summary}` : '';
  const dismissTag = item.dismissible ? ' [dismissible]' : '';
  return `  [${item.severity}] (${item.source}/${item.reason}) ${item.title}${target} @ ${item.at}${dismissTag}${summary}`;
}

export function registerSessionOpsCommands(cli: CliContext): void {
  const { program, client, output } = cli;

  program
    .command('interrupt <session>')
    .description('中断指定会话当前正在运行的轮次')
    .option('--turn <turnId>', '显式指定要中断的活跃轮次 ID（省略时自动读取会话当前可中断轮次）')
    .option('--request-id <uuid>', '调用者生成的幂等操作标识')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (sessionId: string, opts: { turn?: string; requestId?: string; json?: boolean }) => {
        const requestId = parseRequestId(opts.requestId);
        const api = client();
        let turnId = opts.turn?.trim();
        if (!turnId) {
          const detail = await api.read(sessionId, { recentTurns: 1, toolBodies: 'on-demand' });
          turnId = detail.interruptibleTurnId?.trim();
          if (!turnId) {
            throw new Error(
              `会话 ${sessionId} 当前没有可中断的活跃轮次（状态：${detail.session.activity.state}；如需强制指定请传 --turn <turnId>）。`,
            );
          }
        }
        console.error('operationId=' + requestId);
        const receipt = await api.interrupt(sessionId, turnId, requestId);
        const payload = {
          ...receipt,
          sessionId: receipt.sessionId ?? sessionId,
          turnId: receipt.turnId ?? turnId,
          requestId,
        };
        if (opts.json) output(payload);
        else
          console.log(
            `Interrupted session ${payload.sessionId} (turn=${payload.turnId}, requestId=${requestId})`,
          );
      },
    );

  program
    .command('approvals <session>')
    .description('查看指定会话的待审批项（默认读取会话详情；加 --inspect 主动向原生运行时探测）')
    .option('--inspect [approvalId]', '主动调用审批探测接口，可选过滤指定 approvalId')
    .option('--json', '以 JSON 格式输出')
    .action(async (sessionId: string, opts: { inspect?: boolean | string; json?: boolean }) => {
      const api = client();
      if (opts.inspect !== undefined) {
        const all = await api.approvals(sessionId);
        const targetId = typeof opts.inspect === 'string' ? opts.inspect.trim() : undefined;
        if (targetId) {
          const matched = all.find((item) => item.key === targetId);
          if (!matched) {
            throw new Error(`未在会话 ${sessionId} 中找到审批项 "${targetId}"。`);
          }
          const payload = {
            sessionId,
            inspected: true,
            approval: matched,
            approvals: [matched],
          };
          if (opts.json) output(payload);
          else console.log(formatApprovalsText(sessionId, [matched], undefined));
          return;
        }
        const payload = { sessionId, inspected: true, approvals: all };
        if (opts.json) output(payload);
        else console.log(formatApprovalsText(sessionId, all, undefined));
        return;
      }

      const detail = await api.read(sessionId, { recentTurns: 1, toolBodies: 'on-demand' });
      const approvals = detail.approvals ?? [];
      const pendingQuestions = detail.pendingQuestions ?? [];
      const payload = {
        sessionId,
        inspected: false,
        approvals,
        ...(pendingQuestions.length > 0 && { pendingQuestions }),
        ...(detail.staleApproval && { staleApproval: detail.staleApproval }),
      };
      if (opts.json) output(payload);
      else
        console.log(
          formatApprovalsText(sessionId, approvals, pendingQuestions, detail.staleApproval),
        );
    });

  program
    .command('approve <session> <approvalId>')
    .description('对指定会话的待审批项提交审批决定（accept / always / decline）')
    .addOption(
      new Option('--decision <decision>', '审批决定')
        .choices([...APPROVAL_DECISIONS])
        .makeOptionMandatory(),
    )
    .option('--request-id <uuid>', '调用者生成的幂等操作标识')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (
        sessionId: string,
        approvalId: string,
        opts: { decision: Decision; requestId?: string; json?: boolean },
      ) => {
        const key = approvalId.trim();
        if (!key) throw new InvalidArgumentError('<approvalId> 不能为空');
        const requestId = parseRequestId(opts.requestId);
        console.error('operationId=' + requestId);
        await client().decide(sessionId, key, opts.decision, requestId);
        const payload = { ok: true, sessionId, key, decision: opts.decision, requestId };
        if (opts.json) output(payload);
        else
          console.log(`Approval ${key} on ${sessionId}: ${opts.decision} (requestId=${requestId})`);
      },
    );

  program
    .command('answer <session> <questionId>')
    .description('回答指定会话的原生提问（支持单题 --answer、多题 --answers-json 或 --skip）')
    .option('--answer <text>', '提交单个问题的文本回答')
    .option('--answers-json <json>', '提交完整答案 JSON 对象（如 \'{"q1":["yes"]}\'）')
    .option('--item <id>', '配合 --answer 显式指定子问题字段 ID（免额外读取会话详情）')
    .option('--skip', '跳过该问题（仅当来源支持 skip=decline 时可用）')
    .option('--request-id <uuid>', '调用者生成的幂等操作标识')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (
        sessionId: string,
        questionId: string,
        opts: {
          answer?: string;
          answersJson?: string;
          item?: string;
          skip?: boolean;
          requestId?: string;
          json?: boolean;
        },
      ) => {
        const rawQuestionId = questionId.trim();
        if (!rawQuestionId) throw new InvalidArgumentError('<questionId> 不能为空');
        const modes = [
          opts.answer !== undefined,
          opts.answersJson !== undefined,
          Boolean(opts.skip),
        ].filter(Boolean).length;
        if (modes !== 1) {
          throw new InvalidArgumentError(
            '必须且只能指定 --answer <text>、--answers-json <json> 或 --skip 之一',
          );
        }
        if (opts.item !== undefined && opts.answer === undefined) {
          throw new InvalidArgumentError('--item 只能与 --answer 配合使用');
        }
        const requestId = parseRequestId(opts.requestId);
        const api = client();

        let response: QuestionResponse;
        if (opts.skip) {
          response = { key: rawQuestionId, action: 'skip' };
        } else if (opts.answersJson !== undefined) {
          response = {
            key: rawQuestionId,
            action: 'submit',
            answers: parseAnswersJson(opts.answersJson),
          };
        } else {
          const text = opts.answer ?? '';
          if (!text.trim()) throw new InvalidArgumentError('--answer 不能为空');
          if (opts.item !== undefined) {
            const itemId = opts.item.trim();
            if (!itemId) throw new InvalidArgumentError('--item 不能为空');
            response = { key: rawQuestionId, action: 'submit', answers: { [itemId]: [text] } };
          } else {
            const detail = await api.read(sessionId, { recentTurns: 1, toolBodies: 'on-demand' });
            const pending = detail.pendingQuestions ?? [];
            const byKey = pending.find((item) => item.key === rawQuestionId);
            if (byKey) {
              if (byKey.questions.length !== 1) {
                const ids = byKey.questions.map((q) => q.id).join(', ');
                throw new InvalidArgumentError(
                  `问题 "${rawQuestionId}" 包含 ${byKey.questions.length} 个子项（${ids}），请使用 --answers-json 或 --item <id> 指定具体子项。`,
                );
              }
              const fieldId = selectQuestionFieldId(byKey.questions[0]!, text);
              response = { key: byKey.key, action: 'submit', answers: { [fieldId]: [text] } };
            } else {
              const owner = pending.find((item) =>
                item.questions.some((q) => q.id === rawQuestionId),
              );
              const question = owner?.questions.find((q) => q.id === rawQuestionId);
              if (!owner || !question) {
                throw new Error(
                  `未在会话 ${sessionId} 中找到待回答问题 "${rawQuestionId}"（可先运行 pier approvals ${sessionId} 查看问题 key，或传 --answers-json / --item）。`,
                );
              }
              const fieldId = selectQuestionFieldId(question, text);
              response = { key: owner.key, action: 'submit', answers: { [fieldId]: [text] } };
            }
          }
        }

        console.error('operationId=' + requestId);
        const receipt = await api.answerQuestion(sessionId, response, requestId);
        const payload = {
          ...receipt,
          sessionId: receipt.sessionId ?? sessionId,
          key: response.key,
          action: response.action,
          requestId,
        };
        if (opts.json) output(payload);
        else
          console.log(
            `Answered question ${response.key} on ${payload.sessionId} (action=${response.action}, requestId=${requestId})`,
          );
      },
    );

  program
    .command('permission <session> [mode]')
    .description('查询或切换指定会话的权限模式（传 --list 或省略 <mode> 查看可选模式）')
    .option('--list', '列出该会话当前允许切换的权限模式')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (
        sessionId: string,
        mode: string | undefined,
        opts: { list?: boolean; json?: boolean },
      ) => {
        if (opts.list && mode !== undefined) {
          throw new InvalidArgumentError('不能同时传入 <mode> 与 --list');
        }
        const api = client();
        if (opts.list || mode === undefined) {
          const modes = await api.sessionPermissionModes(sessionId);
          const payload = { sessionId, modes };
          if (opts.json) output(payload);
          else console.log(formatPermissionModesText(sessionId, modes));
          return;
        }
        const trimmedMode = mode.trim();
        if (!trimmedMode) throw new InvalidArgumentError('<mode> 不能为空');
        const result = await api.setSessionPermissionMode(sessionId, trimmedMode);
        const payload = { sessionId, ...result };
        if (opts.json) output(payload);
        else console.log(`Session ${sessionId} permission mode set to ${result.permissionMode}`);
      },
    );

  program
    .command('attention')
    .description('查看当前需要关注的会话队列，或恢复/忽略提醒项')
    .option('--restore [sessionId]', '恢复已忽略的提醒（传 sessionId 恢复单项，省略则全部恢复）')
    .option('--dismiss <sessionId>', '忽略指定会话的失败提醒')
    .option('--at <timestamp>', '配合 --dismiss 显式指定事件时间戳（省略时自动从当前队列读取）')
    .option('--dismissals', '仅查看当前已忽略的提醒水位记录')
    .option('--sessions <ids>', '仅筛选指定会话 ID 列表（逗号分隔）')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (opts: {
        restore?: boolean | string;
        dismiss?: string;
        at?: string;
        dismissals?: boolean;
        sessions?: string;
        json?: boolean;
      }) => {
        const actions = [
          opts.restore !== undefined,
          opts.dismiss !== undefined,
          Boolean(opts.dismissals),
        ].filter(Boolean).length;
        if (actions > 1) {
          throw new InvalidArgumentError('--restore、--dismiss 与 --dismissals 不能同时使用');
        }
        if (opts.at !== undefined && opts.dismiss === undefined) {
          throw new InvalidArgumentError('--at 只能与 --dismiss 配合使用');
        }
        const api = client();

        if (opts.restore !== undefined) {
          const target = typeof opts.restore === 'string' ? opts.restore.trim() : '';
          const sessionIds = target ? [target] : undefined;
          const dismissals = await api.restoreAttention(sessionIds);
          const payload = { restored: sessionIds ?? 'all', dismissals };
          if (opts.json) output(payload);
          else
            console.log(
              sessionIds
                ? `Restored attention for ${sessionIds.join(', ')}.`
                : 'Restored all dismissed attention items.',
            );
          return;
        }

        if (opts.dismiss !== undefined) {
          const sessionId = opts.dismiss.trim();
          if (!sessionId) throw new InvalidArgumentError('--dismiss 不能为空');
          let updatedAt = opts.at?.trim();
          if (!updatedAt) {
            const snap = await api.attention({ sessionIds: [sessionId] });
            const matched = snap.items.find((item) => item.sessionId === sessionId);
            if (!matched) {
              throw new Error(
                `当前关注队列中未找到会话 "${sessionId}"（如需强制忽略请传 --at <isoTimestamp>）。`,
              );
            }
            updatedAt = matched.at;
          }
          const dismissals = await api.dismissAttention([{ sessionId, updatedAt }]);
          const payload = { dismissed: { sessionId, updatedAt }, dismissals };
          if (opts.json) output(payload);
          else console.log(`Dismissed attention for ${sessionId} (at=${updatedAt}).`);
          return;
        }

        if (opts.dismissals) {
          const dismissals = await api.attentionDismissals();
          const payload = { dismissals };
          if (opts.json) output(payload);
          else {
            const entries = Object.entries(dismissals);
            if (entries.length === 0) console.log('No dismissed attention items.');
            else {
              console.log(`Dismissed attention items (${entries.length}):`);
              for (const [sid, at] of entries) console.log(`  - ${sid} @ ${at}`);
            }
          }
          return;
        }

        const sessionIds = opts.sessions
          ?.split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        const snapshot = await api.attention(sessionIds?.length ? { sessionIds } : {});
        if (opts.json) output(snapshot);
        else console.log(formatAttentionText(snapshot));
      },
    );
}
