import { PierError, type AttentionItem, type PierEvent } from '@ai-pier/core';
import { stripPoliteClosingQuestions } from './inbox-rules.ts';
import type { CaptainDecisionOption } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import type { TriageDecisionOutcome } from './triage-pipeline.ts';

export interface EscalationContext {
  delegationId: string;
  matterId: string;
  matterTitle: string;
  supervisorSessionId?: string;
  childSessionId?: string;
  escalationRevision: string;
  goal?: string;
  reason?: string;
  options: string[];
  /**
   * Authoritative single-hop parent escalation handling fact from Matters
   * (`delegation.escalated` payload and `/api/attention` item metadata):
   * - `true`: Matters confirmed single-hop parent alert handling on `parentAlertMatterId`.
   * - `false`: Matters explicitly confirmed NO parent coordinator handled this escalation.
   * - `undefined`: legacy payload/attention lacking the authoritative fact (falls back
   *   strictly to direct single-hop parent `ancestorGroupIds[0]`, never grandparent).
   */
  parentAlertHandled?: boolean;
  parentAlertMatterId?: string;
  parentAlertSessionId?: string;
}

interface ParentAlertHandlingFact {
  parentAlertHandled?: boolean;
  parentAlertMatterId?: string;
  parentAlertSessionId?: string;
}

const TRANSIENT_ERROR_CODES = new Set([
  'delivery_unknown',
  'broker_detached',
  'server_shutting_down',
  'runtime_unavailable',
  'timeout',
  'hub_unreachable',
  'upstream_unavailable',
  'service_unavailable',
]);

/**
 * Definitive permission/authentication rejection (HTTP 401 / 403).
 * Safe to treat as access denied for the current principal without blocking cursor advancement.
 */
export function isDefinitiveAccessDeniedError(error: unknown): boolean {
  return error instanceof PierError && (error.status === 401 || error.status === 403);
}

/**
 * Transient unavailability that MUST block cursor advancement and trigger bounded backoff retry:
 * - 5xx responses
 * - startup 404 (route or runtime index not ready yet)
 * - 408 / 429
 * - known transient/broker/shutdown error codes
 * - non-PierError network/timeout/IO failures
 */
export function isTransientCollectorError(error: unknown): boolean {
  if (isDefinitiveAccessDeniedError(error)) return false;
  if (error instanceof PierError) {
    if (
      error.status === 404 ||
      error.status === 408 ||
      error.status === 429 ||
      error.status >= 500
    ) {
      return true;
    }
    return TRANSIENT_ERROR_CODES.has(error.code);
  }
  return true;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function readRevisionString(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return readNonEmptyString(value);
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const clean = readNonEmptyString(item);
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function readParentAlertFactFromRecord(
  record: Record<string, unknown> | undefined,
): ParentAlertHandlingFact {
  if (!record) return {};
  const candidates: Record<string, unknown>[] = [record];
  if (isPlainRecord(record.meta)) candidates.push(record.meta);
  if (isPlainRecord(record.data)) candidates.push(record.data);

  let parentAlertHandled: boolean | undefined;
  let parentAlertMatterId: string | undefined;
  let parentAlertSessionId: string | undefined;
  for (const candidate of candidates) {
    if (parentAlertHandled === undefined) {
      parentAlertHandled = readOptionalBoolean(candidate.parentAlertHandled);
    }
    if (parentAlertMatterId === undefined) {
      parentAlertMatterId = readNonEmptyString(candidate.parentAlertMatterId);
    }
    if (parentAlertSessionId === undefined) {
      parentAlertSessionId = readNonEmptyString(candidate.parentAlertSessionId);
    }
  }
  return {
    ...(parentAlertHandled !== undefined && { parentAlertHandled }),
    ...(parentAlertMatterId && { parentAlertMatterId }),
    ...(parentAlertSessionId && { parentAlertSessionId }),
  };
}

export function extractAttentionDelegationId(item: AttentionItem): string | undefined {
  return readNonEmptyString(item.metadata?.delegationId) ?? readNonEmptyString(item.resourceId);
}

export function isMattersEscalationAttentionItem(item: AttentionItem): boolean {
  return (
    item.source === 'matters' &&
    item.reason === 'needs-human' &&
    Boolean(extractAttentionDelegationId(item))
  );
}

export function buildEscalationSourceTurnId(
  delegationId: string,
  escalationRevision: string | number,
): string {
  return `escalation:${delegationId}:${String(escalationRevision)}`;
}

function extractGoalFromAttentionTitle(
  rawTitle: string | undefined,
  matterTitle: string | undefined,
): string | undefined {
  const title = readNonEmptyString(rawTitle);
  if (!title) return undefined;
  const mt = readNonEmptyString(matterTitle);
  if (mt) {
    for (const sep of [': ', '：', ' - ']) {
      const prefix = `${mt}${sep}`;
      if (title.startsWith(prefix)) {
        return readNonEmptyString(title.slice(prefix.length));
      }
    }
    if (title === mt) return undefined;
  }
  return title;
}

export function extractEscalationContextFromAttentionItem(
  item: AttentionItem,
): EscalationContext | undefined {
  const delegationId = extractAttentionDelegationId(item);
  if (!delegationId) return undefined;
  const meta = item.metadata ?? {};
  const matterId =
    readNonEmptyString(meta.matterId) ?? readNonEmptyString(item.parentResourceId) ?? '';
  if (!matterId) return undefined;
  const matterTitle = readNonEmptyString(meta.matterTitle) ?? matterId;
  const supervisorSessionId = readNonEmptyString(meta.supervisorSessionId);
  const childSessionId =
    readNonEmptyString(meta.childSessionId) ?? readNonEmptyString(item.sessionId);
  const escalationRevision = readRevisionString(meta.escalationRevision) ?? '1';
  const goal =
    readNonEmptyString(meta.goal) ?? extractGoalFromAttentionTitle(item.title, matterTitle);
  const reason = readNonEmptyString(meta.reason) ?? readNonEmptyString(item.summary);
  const options = readStringArray(meta.options);
  const parentAlert = readParentAlertFactFromRecord(item.metadata);
  return {
    delegationId,
    matterId,
    matterTitle,
    ...(supervisorSessionId && { supervisorSessionId }),
    ...(childSessionId && { childSessionId }),
    escalationRevision,
    ...(goal && { goal }),
    ...(reason && { reason }),
    options,
    ...(parentAlert.parentAlertHandled !== undefined && {
      parentAlertHandled: parentAlert.parentAlertHandled,
    }),
    ...(parentAlert.parentAlertMatterId && {
      parentAlertMatterId: parentAlert.parentAlertMatterId,
    }),
    ...(parentAlert.parentAlertSessionId && {
      parentAlertSessionId: parentAlert.parentAlertSessionId,
    }),
  };
}

export function extractEscalationContextFromEvent(params: {
  event: PierEvent;
  attentionItem?: AttentionItem;
  fallbackMatterId: string;
  fallbackMatterTitle: string;
  fallbackSupervisorSessionId?: string;
}): EscalationContext {
  const {
    event,
    attentionItem,
    fallbackMatterId,
    fallbackMatterTitle,
    fallbackSupervisorSessionId,
  } = params;
  const fromAttention = attentionItem
    ? extractEscalationContextFromAttentionItem(attentionItem)
    : undefined;
  const payload = event.payload ?? {};

  const delegationId =
    fromAttention?.delegationId ??
    readNonEmptyString(payload.delegationId) ??
    readNonEmptyString(event.resourceId) ??
    'matter';
  const matterId =
    fromAttention?.matterId ?? readNonEmptyString(payload.matterId) ?? fallbackMatterId;
  const matterTitle =
    fromAttention?.matterTitle ??
    readNonEmptyString(payload.matterTitle) ??
    readNonEmptyString(fallbackMatterTitle) ??
    matterId;
  const supervisorSessionId =
    fromAttention?.supervisorSessionId ??
    readNonEmptyString(payload.supervisorSessionId) ??
    readNonEmptyString(fallbackSupervisorSessionId);
  const childSessionId =
    fromAttention?.childSessionId ??
    readNonEmptyString(payload.childSessionId) ??
    readNonEmptyString(event.sessionId);
  const escalationRevision =
    (attentionItem ? readRevisionString(attentionItem.metadata?.escalationRevision) : undefined) ??
    readRevisionString(payload.escalationRevision) ??
    String(event.cursor);
  const goal = fromAttention?.goal ?? readNonEmptyString(payload.goal);
  const reason = fromAttention?.reason ?? readNonEmptyString(payload.reason);
  const payloadOptions = readStringArray(payload.options);
  const options = fromAttention?.options.length ? fromAttention.options : payloadOptions;
  const payloadParentAlert = readParentAlertFactFromRecord(payload);
  const parentAlertHandled =
    fromAttention?.parentAlertHandled !== undefined
      ? fromAttention.parentAlertHandled
      : payloadParentAlert.parentAlertHandled;
  const parentAlertMatterId =
    parentAlertHandled === false
      ? undefined
      : fromAttention?.parentAlertHandled !== undefined
        ? (fromAttention.parentAlertMatterId ??
          (payloadParentAlert.parentAlertHandled !== false
            ? payloadParentAlert.parentAlertMatterId
            : undefined))
        : (payloadParentAlert.parentAlertMatterId ?? fromAttention?.parentAlertMatterId);
  const parentAlertSessionId =
    parentAlertHandled === false
      ? undefined
      : fromAttention?.parentAlertHandled !== undefined
        ? (fromAttention.parentAlertSessionId ??
          (payloadParentAlert.parentAlertHandled !== false
            ? payloadParentAlert.parentAlertSessionId
            : undefined))
        : (payloadParentAlert.parentAlertSessionId ?? fromAttention?.parentAlertSessionId);

  return {
    delegationId,
    matterId,
    matterTitle,
    ...(supervisorSessionId && { supervisorSessionId }),
    ...(childSessionId && { childSessionId }),
    escalationRevision,
    ...(goal && { goal }),
    ...(reason && { reason }),
    options,
    ...(parentAlertHandled !== undefined && { parentAlertHandled }),
    ...(parentAlertMatterId && { parentAlertMatterId }),
    ...(parentAlertSessionId && { parentAlertSessionId }),
  };
}

function extractOptionsFromAssistantText(text: string): CaptainDecisionOption[] {
  const extracted: CaptainDecisionOption[] = [];
  const seenLabels = new Set<string>();
  const optionLineRe =
    /^\s*(?:[-*•]\s*)?(?:(方案|选项)\s*([A-Z1-9])|(?:Option)\s*([A-Z1-9]))\s*[:：\-—]?\s*(.*)$/i;
  for (const rawLine of text.split(/\r?\n/)) {
    const match = optionLineRe.exec(rawLine);
    if (!match) continue;
    const key = (match[2] ?? match[3] ?? '').toUpperCase();
    const desc = sanitizeProjectionText(match[4], 64, '');
    const prefix = match[1] ? `${match[1]} ${key}` : `Option ${key}`;
    const label = desc ? `${prefix}：${desc}` : prefix;
    if (seenLabels.has(prefix)) continue;
    seenLabels.add(prefix);
    extracted.push({
      id: `option-${key.toLowerCase()}`,
      label,
      ...(extracted.length === 0 && { recommended: true }),
    });
    if (extracted.length >= 4) break;
  }
  return extracted;
}

function buildEscalationOptions(
  rawOptions: readonly string[],
  assistantText: string,
): CaptainDecisionOption[] {
  if (rawOptions.length >= 2) {
    return rawOptions.slice(0, 4).map((opt, idx) => ({
      id: `option-${idx + 1}`,
      label: sanitizeProjectionText(opt, 80, `选项 ${idx + 1}`),
      ...(idx === 0 && { recommended: true }),
    }));
  }
  if (rawOptions.length === 1) {
    return [
      {
        id: 'option-1',
        label: sanitizeProjectionText(rawOptions[0], 80, '按建议处理'),
        recommended: true,
      },
      {
        id: 'hold',
        label: '暂缓，先人工核查',
        effect: '先查看主控与子会话结果再做决定',
      },
    ];
  }
  const fromText = extractOptionsFromAssistantText(assistantText);
  if (fromText.length >= 2) {
    return fromText;
  }
  return [
    {
      id: 'confirm',
      label: '确认按建议执行',
      effect: '授权主控按当前建议继续推进',
      recommended: true,
    },
    {
      id: 'hold',
      label: '暂缓，先人工核查',
      effect: '先查看主控与子会话结果再做决定',
    },
  ];
}

function extractQuestionFromAssistantText(text: string): string | undefined {
  const core = stripPoliteClosingQuestions(text);
  const lines = core
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter(Boolean);
  return (
    lines.find((line) => /[？?]$/.test(line)) ??
    lines.find((line) =>
      /请确认|请拍板|请决定|是否|方案|选项|confirm|approve|choose|option|blocked/i.test(line),
    ) ??
    lines[0]
  );
}

/**
 * Constructs a complete, clear L0 escalation decision card directly from `/api/attention`
 * and/or escalation event metadata, even when supervisor session history is unreadable or empty.
 * Optionally enriches evidence and summary with supervisor assistant text when readable.
 */
export function buildEscalationDecisionOutcome(
  ctx: EscalationContext,
  assistantText = '',
): TriageDecisionOutcome {
  const cleanAssistant = assistantText.trim();
  const matterTitle = sanitizeProjectionText(ctx.matterTitle, 80, ctx.matterId || '事项');

  let question: string;
  if (ctx.goal) {
    const rawQuestion = ctx.goal.includes(matterTitle)
      ? `${ctx.goal}（需要你拍板处理）`
      : `「${matterTitle}」委托「${ctx.goal}」需要你拍板处理`;
    question = sanitizeProjectionText(rawQuestion, 180, `「${matterTitle}」需要你拍板处理。`);
  } else if (ctx.reason) {
    question = sanitizeProjectionText(
      ctx.reason,
      180,
      `「${matterTitle}」已上报待拍板事项，请确认处理方向。`,
    );
  } else {
    const fromText = cleanAssistant ? extractQuestionFromAssistantText(cleanAssistant) : undefined;
    question = fromText
      ? sanitizeProjectionText(
          fromText,
          180,
          `「${matterTitle}」已上报待拍板事项，请确认处理方向。`,
        )
      : sanitizeProjectionText(
          `「${matterTitle}」已上报待拍板事项，请确认处理方向。`,
          180,
          '事项已上报，需要你的确认。',
        );
  }

  const whyNeedsUser = ctx.reason
    ? sanitizeProjectionText(
        ctx.reason,
        180,
        '该事项委托已升级至待人工拍板状态，需要你的最终裁决。',
      )
    : '该事项已显式上报至船长待拍板队列，需要你的最终裁决。';

  const evidence: string[] = [];
  const pushEvidence = (raw: string | undefined) => {
    const clean = sanitizeProjectionText(raw, 200, '');
    if (clean && !evidence.includes(clean) && evidence.length < 4) {
      evidence.push(clean);
    }
  };
  if (ctx.reason) pushEvidence(`升级原因：${ctx.reason}`);
  if (ctx.goal) pushEvidence(`委托目标：${ctx.goal}`);
  if (ctx.delegationId && ctx.delegationId !== 'matter') {
    pushEvidence(`委托 ID：${ctx.delegationId}`);
  }
  if (cleanAssistant) {
    const lines = stripPoliteClosingQuestions(cleanAssistant)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of lines) {
      if (evidence.length >= 4) break;
      pushEvidence(line);
    }
  }

  const options = buildEscalationOptions(ctx.options, cleanAssistant);
  const summaryParts = [
    ctx.goal ? `委托目标：${ctx.goal}` : '',
    ctx.reason ? `升级原因：${ctx.reason}` : '',
    cleanAssistant ? `主控摘要：${cleanAssistant}` : '',
  ].filter(Boolean);
  const rawSummary = summaryParts.join('\n') || question;
  const summary = rawSummary.length > 2000 ? rawSummary.slice(0, 1999) + '…' : rawSummary;

  return {
    verdict: 'decision',
    bucket: 'action_needed',
    priority: 'urgent',
    severity: 'urgent',
    sourceKind: 'escalation',
    question,
    whyNeedsUser,
    evidence,
    options,
    triageReason: 'l0_matter_escalated',
    summary,
  };
}
