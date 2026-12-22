import type { Decision, PendingQuestion } from '@ai-pier/core';
import type {
  NotifyApprovalDetail,
  NotifyEscalationDetail,
  NotifyQuestionDetail,
  NotifyTurnTerminalDetail,
} from '../model.ts';
import type { StoredFeishuSessionSnapshotItem } from '../store.ts';

export type FeishuCardJson = Record<string, unknown>;

export const APPROVAL_DESCRIPTION_MAX_CHARS = 800;

export function scrubSensitiveTokens(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
      '[REDACTED]',
    )
    .replace(
      /((?:^|[\s{,(\[;`?&#<|])["']?(?:[A-Za-z0-9_.-]*?(?:app_secret|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret))["']?\s*[:=]\s*")((?:\\.|[^"\\\r\n]){4,})(")/gi,
      '$1[REDACTED]$3',
    )
    .replace(
      /((?:^|[\s{,(\[;`?&#<|])["']?(?:[A-Za-z0-9_.-]*?(?:app_secret|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret))["']?\s*[:=]\s*')((?:\\.|[^'\\\r\n]){4,})(')/gi,
      '$1[REDACTED]$3',
    )
    .replace(
      /((?:^|[\s{,(\[;`?&#<|])["']?(?:[A-Za-z0-9_.-]*?(?:app_secret|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret))["']?\s*[:=]\s*(?!["']))[^\s"',;}{`&#)\]>|]{4,}/gi,
      '$1[REDACTED]',
    );
}

function truncate(text: string, maxLen: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return trimmed.slice(0, Math.max(1, maxLen - 1)) + '…';
}

export function stripPierSystemTags(text: string): string {
  return text
    .replace(
      /<pier-(?:intake|intake-wakeup|matter)\b[^>]*>[\s\S]*?<\/pier-(?:intake|intake-wakeup|matter)>/gi,
      '',
    )
    .replace(/<pier-(?:intake|intake-wakeup|matter)\b[\s\S]*$/gi, '');
}

export function cleanSessionTitle(text: string): string {
  const stripped = stripPierSystemTags(text);
  const firstLine =
    stripped
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? '';
  const cleaned = firstLine
    .replace(/^(?:#+\s+|>\s+|[-*+]\s+)/, '')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned) return scrubSensitiveTokens(cleaned);
  return scrubSensitiveTokens(text.replace(/\s+/g, ' ').trim());
}

function escapeLarkMd(text: string): string {
  return text.replace(/([\\*_~`[\]])/g, '\\$1').replace(/<(?=[a-zA-Z/])/g, '＜');
}

export interface ApprovalCardRenderResult {
  card: FeishuCardJson;
  allowedChoices: Decision[];
  acceptSuppressedForMissingDescription: boolean;
  acceptSuppressedForTruncatedDescription: boolean;
}

export function evaluateApprovalCardSafety(approval: NotifyApprovalDetail): {
  hasDescription: boolean;
  descriptionTruncated: boolean;
  allowedChoices: Decision[];
  acceptSuppressedForMissingDescription: boolean;
  acceptSuppressedForTruncatedDescription: boolean;
} {
  const trimmedDesc = (approval.description ?? '').trim();
  const hasDescription = trimmedDesc.length > 0;
  const descriptionTruncated = trimmedDesc.length > APPROVAL_DESCRIPTION_MAX_CHARS;
  const rawChoices = Array.isArray(approval.choices) ? approval.choices : [];
  const acceptAllowed = hasDescription && !descriptionTruncated;
  const allowedChoices = rawChoices.filter((choice): choice is Decision =>
    choice === 'accept' ? acceptAllowed : choice === 'decline',
  );
  return {
    hasDescription,
    descriptionTruncated,
    allowedChoices,
    acceptSuppressedForMissingDescription: rawChoices.includes('accept') && !hasDescription,
    acceptSuppressedForTruncatedDescription:
      rawChoices.includes('accept') && hasDescription && descriptionTruncated,
  };
}

/**
 * Build a Feishu interactive approval card strictly constrained by `approval.choices`.
 * - Never renders an Accept button if `'accept'` is absent from `choices`.
 * - Never renders a one-click Accept button if `approval.description` is missing/blank OR exceeds
 *   the card truncation limit (incomplete basis for approval).
 * - Scrubs common credential/token patterns before displaying text on the card.
 */
export function buildApprovalCard(input: {
  actionId: string;
  sessionTitle: string;
  approval: NotifyApprovalDetail;
}): ApprovalCardRenderResult {
  const safety = evaluateApprovalCardSafety(input.approval);
  const {
    hasDescription,
    descriptionTruncated,
    allowedChoices,
    acceptSuppressedForMissingDescription,
    acceptSuppressedForTruncatedDescription,
  } = safety;

  const safeTitle = scrubSensitiveTokens(input.approval.title || '待确认操作');
  const safeSessionTitle = cleanSessionTitle(input.sessionTitle || input.approval.sessionId);

  const elements: Record<string, unknown>[] = [
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `**审批项**：${truncate(safeTitle, 160)}`,
      },
    },
  ];

  if (hasDescription) {
    const safeDesc = scrubSensitiveTokens(input.approval.description);
    elements.push({
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `**说明**：\n${truncate(safeDesc, APPROVAL_DESCRIPTION_MAX_CHARS)}`,
      },
    });
    if (descriptionTruncated) {
      elements.push({
        tag: 'note',
        elements: [
          {
            tag: 'plain_text',
            content: '内容过长无法完整展示，暂不支持一键批准，请到 Pier 查看完整内容后再决定。',
          },
        ],
      });
    }
  } else {
    elements.push({
      tag: 'note',
      elements: [
        {
          tag: 'plain_text',
          content: '缺少足够说明，暂不支持一键批准，请到 Pier 查看详情后再处理。',
        },
      ],
    });
  }

  if (allowedChoices.length > 0) {
    const actions = allowedChoices.map((choice, optionIndex) => ({
      tag: 'button',
      type: choice === 'accept' ? 'primary' : 'danger',
      text: {
        tag: 'plain_text',
        content: choice === 'accept' ? '批准' : '拒绝',
      },
      value: {
        actionId: input.actionId,
        optionIndex,
      },
    }));
    elements.push({ tag: 'action', actions });
  }

  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: '直接回复即可追问',
      },
    ],
  });

  return {
    card: {
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        template: 'orange',
        title: { tag: 'plain_text', content: `${truncate(safeSessionTitle, 60)} · 待审批` },
      },
      elements,
    },
    allowedChoices,
    acceptSuppressedForMissingDescription,
    acceptSuppressedForTruncatedDescription,
  };
}

/**
 * Determine whether a PendingQuestion can be answered via single-click option buttons
 * (single question, single-select, options present, no custom write-in required).
 */
export function isSimpleSingleSelectQuestion(pending: PendingQuestion): boolean {
  if (pending.questions.length !== 1) return false;
  const q = pending.questions[0];
  return Boolean(q && !q.multiple && !q.allowCustom && q.options && q.options.length > 0);
}

export function buildQuestionCard(input: {
  actionId: string;
  sessionTitle: string;
  question: NotifyQuestionDetail;
}): FeishuCardJson {
  const { pending, sessionId } = input.question;
  const safeSessionTitle = cleanSessionTitle(input.sessionTitle || sessionId);
  const elements: Record<string, unknown>[] = [];

  if (isSimpleSingleSelectQuestion(pending)) {
    const q = pending.questions[0]!;
    const optionLines = (q.options ?? [])
      .map(
        (opt, idx) =>
          `${idx + 1}. **${truncate(scrubSensitiveTokens(opt.label), 80)}**${
            opt.description ? ` — ${truncate(scrubSensitiveTokens(opt.description), 120)}` : ''
          }`,
      )
      .join('\n');
    elements.push({
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `**问题**：${truncate(scrubSensitiveTokens(q.title), 240)}\n${optionLines}`,
      },
    });
    const actions: Record<string, unknown>[] = (q.options ?? []).map((opt, optionIndex) => ({
      tag: 'button',
      type: optionIndex === 0 ? 'primary' : 'default',
      text: { tag: 'plain_text', content: truncate(scrubSensitiveTokens(opt.label), 40) },
      value: { actionId: input.actionId, optionIndex },
    }));
    if (pending.skip === 'decline') {
      actions.push({
        tag: 'button',
        type: 'danger',
        text: { tag: 'plain_text', content: '跳过' },
        value: { actionId: input.actionId, optionIndex: -1 },
      });
    }
    elements.push({ tag: 'action', actions });
  } else {
    const formElements: Record<string, unknown>[] = [];
    for (let i = 0; i < pending.questions.length; i++) {
      const q = pending.questions[i]!;
      formElements.push({
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: `**Q${i + 1}**：${truncate(scrubSensitiveTokens(q.title), 240)}${q.required === false ? '（选填）' : ''}`,
        },
      });
      if (q.options && q.options.length > 0) {
        formElements.push({
          tag: q.multiple ? 'multi_select_static' : 'select_static',
          name: `q_${i}`,
          placeholder: {
            tag: 'plain_text',
            content: q.multiple ? '选择一个或多个选项' : '请选择一个选项',
          },
          options: q.options.map((opt, optionIndex) => ({
            text: { tag: 'plain_text', content: truncate(scrubSensitiveTokens(opt.label), 60) },
            // Use opaque index tokens instead of raw option values so sensitive values are never sent to Feishu.
            value: `opt:${optionIndex}`,
          })),
        });
      }
      if (q.allowCustom) {
        formElements.push({
          tag: 'input',
          name: `q_${i}_custom`,
          placeholder: { tag: 'plain_text', content: '自定义补充回答（可选）' },
        });
      }
    }
    formElements.push({
      tag: 'button',
      name: 'submit_answers',
      action_type: 'form_submit',
      type: 'primary',
      text: { tag: 'plain_text', content: '提交回答' },
      value: { actionId: input.actionId, optionIndex: 0 },
    });
    elements.push({
      tag: 'form',
      name: 'pier_question_form',
      elements: formElements,
    });
    if (pending.skip === 'decline') {
      elements.push({
        tag: 'action',
        actions: [
          {
            tag: 'button',
            type: 'danger',
            text: { tag: 'plain_text', content: '跳过此问题' },
            value: { actionId: input.actionId, optionIndex: -1 },
          },
        ],
      });
    }
  }

  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: '直接回复即可补充说明',
      },
    ],
  });

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: `${truncate(safeSessionTitle, 60)} · 待回答` },
    },
    elements,
  };
}

export function buildEscalationCard(input: {
  actionId: string;
  escalation: NotifyEscalationDetail;
}): FeishuCardJson {
  const { escalation } = input;
  const matterHeading = truncate(
    scrubSensitiveTokens(escalation.matterTitle || escalation.goal || '事项'),
    60,
  );
  const elements: Record<string, unknown>[] = [
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content:
          `**任务目标**：${truncate(scrubSensitiveTokens(escalation.goal), 200)}\n` +
          `**需要你定**：${truncate(scrubSensitiveTokens(escalation.reason), 600)}`,
      },
    },
  ];

  if (escalation.options.length > 0) {
    if (!input.actionId) throw new Error('Matters escalation buttons require an action ID.');
    const actions = escalation.options.map((opt, optionIndex) => ({
      tag: 'button',
      type: optionIndex === 0 ? 'primary' : 'default',
      text: { tag: 'plain_text', content: truncate(scrubSensitiveTokens(opt), 48) },
      value: { actionId: input.actionId, optionIndex },
    }));
    elements.push({ tag: 'action', actions });
  }

  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: escalation.options.length
          ? '直接回复即可指导该任务，或前往 Pier 处理'
          : '没有预设选项，直接回复即可指导该任务，或前往 Pier 处理。',
      },
    ],
  });

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'red',
      title: { tag: 'plain_text', content: `${matterHeading} · 待拍板` },
    },
    elements,
  };
}

const TURN_CARD_MAX_BYTES = 22_000;

function closeMarkdownFence(text: string): string {
  return (text.match(/```/g)?.length ?? 0) % 2 ? text + '\n```' : text;
}

export function buildTurnTerminalCard(input: {
  sessionTitle: string;
  deviceName?: string;
  turnTerminal: NotifyTurnTerminalDetail;
}): FeishuCardJson {
  const { turnTerminal, deviceName } = input;
  const failed = turnTerminal.status === 'failed';
  const role = turnTerminal.role === 'coordinator' ? '主控' : '';
  const title = truncate(cleanSessionTitle(input.sessionTitle || turnTerminal.sessionId), 60);
  const device = deviceName ? truncate(scrubSensitiveTokens(deviceName), 40) : '';
  const text = scrubSensitiveTokens(
    turnTerminal.finalText || (failed ? '任务执行失败，请到 Pier 查看详情。' : ''),
  );
  const reply = { tag: 'markdown', content: text };
  const elements: FeishuCardJson[] = [];
  // Only the first card's worth of code points can fit, even for a single unbroken line.
  const chars = Array.from(text.slice(0, TURN_CARD_MAX_BYTES));
  if (chars.length > 600 || text.split('\n', 13).length > 12) {
    const preview = chars.slice(0, 240).join('').split('\n', 4).join('\n').trimEnd();
    elements.push(
      { tag: 'markdown', content: closeMarkdownFence(preview + '…') },
      {
        tag: 'collapsible_panel',
        expanded: false,
        header: { title: { tag: 'markdown', content: '**展开完整回复**' } },
        elements: [reply],
      },
    );
  } else {
    elements.push(reply);
  }
  const footer = [role, device, '回复此话题继续对话'].filter(Boolean).join(' · ');
  elements.push({
    tag: 'markdown',
    content: footer,
  });

  const card = {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true, enable_forward: false },
    header: {
      template: failed ? 'red' : 'green',
      title: {
        tag: 'plain_text',
        content: `${title} · ${failed ? '执行失败' : '已回复'}`,
      },
    },
    body: { elements },
  };
  const cardBytes = () => Buffer.byteLength(JSON.stringify(card), 'utf8');
  if (cardBytes() > TURN_CARD_MAX_BYTES) {
    const notice = '\n\n> 内容较长，其余部分请到 Pier 查看。';
    // Reserve space for a closing fence while finding the largest JSON-safe prefix.
    let low = 0;
    let high = chars.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      reply.content = chars.slice(0, mid).join('') + '\n```' + notice;
      if (cardBytes() <= TURN_CARD_MAX_BYTES) low = mid;
      else high = mid - 1;
    }
    const prefix = chars.slice(0, low).join('');
    const lineEnd = prefix.lastIndexOf('\n');
    const trimmed = lineEnd > prefix.length * 0.6 ? prefix.slice(0, lineEnd) : prefix;
    reply.content = closeMarkdownFence(trimmed) + notice;
    if (cardBytes() > TURN_CARD_MAX_BYTES) throw new Error('Feishu card exceeds byte budget.');
  }
  return card;
}

const activeStateTags: Record<string, { label: string; color: 'green' | 'red' }> = {
  running: { label: '运行中', color: 'green' },
  'waiting-approval': { label: '待审批', color: 'red' },
  'waiting-input': { label: '待回答', color: 'red' },
  failed: { label: '异常', color: 'red' },
  interrupted: { label: '异常', color: 'red' },
};

function baseSessionKey(item: StoredFeishuSessionSnapshotItem): string {
  const title = truncate(cleanSessionTitle(item.title || item.sessionId), 26);
  const role = item.role === 'coordinator' ? '主控' : '';
  const state = activeStateTags[item.activityState ?? '']?.label ?? '';
  const device = item.deviceName ? truncate(scrubSensitiveTokens(item.deviceName), 20) : '';
  return [title, role, state, device].join('\0');
}

function formatSessionLabels(
  items: readonly StoredFeishuSessionSnapshotItem[],
  getIndex: (item: StoredFeishuSessionSnapshotItem, idx: number) => number,
): Array<{ line: string; option: string; button: string }> {
  const keys = items.map(baseSessionKey);
  const keyCounts = new Map<string, number>();
  for (const key of keys) keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);

  const withDir = items.map((item, idx) => {
    const key = keys[idx]!;
    if ((keyCounts.get(key) ?? 0) <= 1) {
      return { key, disambiguator: undefined as string | undefined };
    }
    const dir = item.directoryName
      ? truncate(scrubSensitiveTokens(item.directoryName), 20)
      : undefined;
    return { key: dir ? `${key}\0${dir}` : key, disambiguator: dir };
  });
  const dirCounts = new Map<string, number>();
  for (const entry of withDir) dirCounts.set(entry.key, (dirCounts.get(entry.key) ?? 0) + 1);

  return items.map((item, idx) => {
    const num = getIndex(item, idx);
    const entry = withDir[idx]!;
    const stillDuplicate = (dirCounts.get(entry.key) ?? 0) > 1;
    const shortId = item.sessionId.slice(-6);
    const title = cleanSessionTitle(item.title || item.sessionId);
    const shortTitle = truncate(title, 26);

    const tags: string[] = [];
    if (item.role === 'coordinator') tags.push("<font color='grey'>主控</font>");
    const stateTag = activeStateTags[item.activityState ?? ''];
    if (stateTag) tags.push(`<font color='${stateTag.color}'>${stateTag.label}</font>`);
    if (item.deviceName) {
      tags.push(
        `<font color='grey'>${escapeLarkMd(truncate(scrubSensitiveTokens(item.deviceName), 20))}</font>`,
      );
    }
    if (entry.disambiguator) {
      tags.push(`<font color='grey'>${escapeLarkMd(entry.disambiguator)}</font>`);
    }
    if (stillDuplicate) {
      tags.push(`<font color='grey'>${escapeLarkMd(shortId)}</font>`);
    }

    const suffix = stillDuplicate
      ? entry.disambiguator
        ? `（${entry.disambiguator}/${shortId}）`
        : `（${shortId}）`
      : entry.disambiguator
        ? `（${entry.disambiguator}）`
        : '';

    return {
      line:
        `**${num}.** ${escapeLarkMd(shortTitle)}` +
        (tags.length ? `  ${tags.join("<font color='grey'> · </font>")}` : ''),
      option: truncate(`${num}. ${truncate(title, 24)}${suffix}`, 40),
      button: truncate(`${num}. ${truncate(title, 20)}${suffix}`, 36),
    };
  });
}

export function buildSessionPickerCard(input: {
  actionId: string;
  sessions: readonly StoredFeishuSessionSnapshotItem[];
  query?: string;
}): FeishuCardJson {
  const formatted = formatSessionLabels(input.sessions.slice(0, 10), (item) => item.index);
  const query = input.query
    ? `<font color='grey'>搜索：${escapeLarkMd(truncate(scrubSensitiveTokens(input.query), 40))}</font>\n`
    : '';
  return {
    config: { wide_screen_mode: true, update_multi: true, enable_forward: false },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: '选择要聊的对话' },
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: query + formatted.map((entry) => entry.line).join('\n'),
        },
      },
      { tag: 'hr' },
      {
        tag: 'form',
        name: 'pier_session_send_form',
        elements: [
          {
            tag: 'select_static',
            name: 'session_idx',
            placeholder: { tag: 'plain_text', content: '选一个对话' },
            options: formatted.map((entry, idx) => ({
              text: { tag: 'plain_text', content: entry.option },
              value: `s:${idx}`,
            })),
          },
          {
            tag: 'input',
            name: 'message',
            placeholder: { tag: 'plain_text', content: '想说什么…' },
          },
          {
            tag: 'button',
            name: 'send_message',
            action_type: 'form_submit',
            type: 'primary',
            text: { tag: 'plain_text', content: '发送' },
            value: { actionId: input.actionId, optionIndex: 0 },
          },
        ],
      },
      {
        tag: 'note',
        elements: [
          {
            tag: 'plain_text',
            content: '也可直接发 /1 消息 或 /to 关键词 消息',
          },
        ],
      },
    ],
  };
}

export function buildSessionDisambiguateCard(input: {
  actionId: string;
  keyword: string;
  messagePreview: string;
  candidates: readonly StoredFeishuSessionSnapshotItem[];
}): FeishuCardJson {
  const keyword = truncate(scrubSensitiveTokens(input.keyword), 40);
  const preview = truncate(scrubSensitiveTokens(input.messagePreview).replace(/\s+/g, ' '), 120);
  const candidates = input.candidates.slice(0, 6);
  const formatted = formatSessionLabels(candidates, (_item, idx) => idx + 1);
  return {
    config: { wide_screen_mode: true, update_multi: true, enable_forward: false },
    header: {
      template: 'orange',
      title: { tag: 'plain_text', content: '你想发给哪一个？' },
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: `<font color='grey'>与“${escapeLarkMd(keyword)}”相关的对话 · 待发：${escapeLarkMd(preview)}</font>`,
        },
      },
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: formatted.map((entry) => entry.line).join('\n'),
        },
      },
      { tag: 'hr' },
      {
        tag: 'action',
        actions: candidates.map((_item, optionIndex) => ({
          tag: 'button',
          type: 'default',
          text: {
            tag: 'plain_text',
            content: formatted[optionIndex]!.button,
          },
          value: { actionId: input.actionId, optionIndex },
        })),
      },
    ],
  };
}

export function buildActionStatusCard(input: {
  title: string;
  sessionId: string;
  status: 'processing' | 'succeeded' | 'uncertain' | 'failed';
  detail: string;
}): FeishuCardJson {
  const template =
    input.status === 'succeeded'
      ? 'green'
      : input.status === 'uncertain'
        ? 'orange'
        : input.status === 'failed'
          ? 'red'
          : 'wathet';
  const badge =
    input.status === 'succeeded'
      ? '已完成'
      : input.status === 'uncertain'
        ? '请核对'
        : input.status === 'failed'
          ? '未成功'
          : '处理中…';
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template,
      title: { tag: 'plain_text', content: `${input.title} · ${badge}` },
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: truncate(scrubSensitiveTokens(input.detail), 1000),
        },
      },
      ...(input.sessionId
        ? [
            {
              tag: 'note',
              elements: [
                {
                  tag: 'plain_text',
                  content: '回复此话题即可继续对话',
                },
              ],
            },
          ]
        : []),
    ],
  };
}
