import {
  PierError,
  validateQuestionResponse,
  type PendingQuestion,
  type QuestionResponse,
} from '@ai-pier/core';
import type { StoredFeishuAction } from '../store.ts';
import { isSimpleSingleSelectQuestion, scrubSensitiveTokens } from './feishu-cards.ts';

export function actionCardTitle(kind: StoredFeishuAction['kind']): string {
  switch (kind) {
    case 'approval':
      return '审批';
    case 'question':
      return '问答';
    case 'escalation':
      return '拍板';
    case 'session_picker':
    case 'session_disambiguate':
      return '发送消息';
  }
}

export function parseInboundText(content: string | undefined): string {
  if (!content) return '';
  try {
    const parsed = JSON.parse(content) as { text?: unknown };
    const raw = typeof parsed.text === 'string' ? parsed.text : '';
    // Strip Feishu mention placeholders like "@_user_1 " when present.
    return raw.replace(/@_user_\d+\s*/g, '').trim();
  } catch {
    return '';
  }
}

export function buildQuestionResponseFromCallback(
  pending: PendingQuestion,
  optionIndex: number | undefined,
  formValue: Record<string, unknown> | undefined,
): { response: QuestionResponse; summary: string } {
  if (optionIndex === -1) {
    const response: QuestionResponse = { key: pending.key, action: 'skip' };
    validateQuestionResponse(pending, response);
    return { response, summary: '跳过此问题' };
  }

  if (isSimpleSingleSelectQuestion(pending) && !formValue) {
    const q = pending.questions[0]!;
    const opt =
      typeof optionIndex === 'number' && Number.isInteger(optionIndex)
        ? q.options?.[optionIndex]
        : undefined;
    if (!opt) {
      throw new PierError('invalid_request', '所选回答选项无效。', 400);
    }
    const response: QuestionResponse = {
      key: pending.key,
      action: 'submit',
      answers: { [q.id]: [opt.value] },
    };
    validateQuestionResponse(pending, response);
    return { response, summary: scrubSensitiveTokens(opt.label) };
  }

  const resolveOptionToken = (
    q: PendingQuestion['questions'][number],
    raw: string,
  ): { value: string; label: string } => {
    const match = /^opt:(\d+)$/.exec(raw);
    if (!match) {
      throw new PierError('invalid_request', '所选回答选项无效。', 400);
    }
    const idx = Number(match[1]);
    const opt = Number.isInteger(idx) ? q.options?.[idx] : undefined;
    if (!opt) {
      throw new PierError('invalid_request', '所选回答选项无效。', 400);
    }
    return { value: opt.value, label: scrubSensitiveTokens(opt.label) };
  };

  const answers: Record<string, string[]> = {};
  const summaries: string[] = [];
  for (let i = 0; i < pending.questions.length; i++) {
    const q = pending.questions[i]!;
    const rawSelected = formValue?.[`q_${i}`];
    const rawCustom = formValue?.[`q_${i}_custom`];
    const selectedValues: string[] = [];
    const selectedLabels: string[] = [];
    if (Array.isArray(rawSelected)) {
      for (const item of rawSelected) {
        if (typeof item === 'string' && item.trim()) {
          const resolved = resolveOptionToken(q, item.trim());
          selectedValues.push(resolved.value);
          selectedLabels.push(resolved.label);
        }
      }
    } else if (typeof rawSelected === 'string' && rawSelected.trim()) {
      const resolved = resolveOptionToken(q, rawSelected.trim());
      selectedValues.push(resolved.value);
      selectedLabels.push(resolved.label);
    }
    const customText = typeof rawCustom === 'string' ? rawCustom.trim() : '';
    if (customText) {
      if (q.customId) {
        answers[q.customId] = [customText];
      } else {
        selectedValues.push(customText);
      }
      summaries.push(scrubSensitiveTokens(customText));
    }
    if (selectedValues.length > 0) {
      answers[q.id] = selectedValues;
      if (selectedLabels.length > 0) {
        summaries.push(selectedLabels.join(', '));
      }
    }
  }
  const response: QuestionResponse = {
    key: pending.key,
    action: 'submit',
    answers,
  };
  validateQuestionResponse(pending, response);
  return { response, summary: summaries.join(' / ') || '已提交回答' };
}
