import { z } from 'zod';
import type {
  Access,
  Agent,
  Detail,
  Message,
  NativeDetail,
  Session,
  TurnSummary,
} from './index.ts';
import { parsePromptEnvelopes } from './mentions.ts';
import {
  MAX_TURN_FAILURE_LINKS,
  extractTurnFailureLinks,
  normalizeTurnFailureLinks,
  sanitizeActionLabel,
  sanitizeActionUrl,
  splitTextWithSafeUrls,
  turnFailureLinkSchema,
  type TextUrlSegment,
  type TurnFailureLink,
} from './turn-failure-links.ts';
import {
  collectFailureFields,
  parseResetTimestamp,
  sanitizeFailureDetail,
  type ExtractedFailureFields,
} from './turn-failure-parse.ts';

export { parseResetTimestamp, sanitizeFailureDetail } from './turn-failure-parse.ts';
export {
  MAX_TURN_FAILURE_LINKS,
  extractTurnFailureLinks,
  normalizeTurnFailureLinks,
  sanitizeActionLabel,
  sanitizeActionUrl,
  splitTextWithSafeUrls,
  turnFailureLinkSchema,
  type TextUrlSegment,
  type TurnFailureLink,
} from './turn-failure-links.ts';

export const turnFailureKinds = [
  'quota_exhausted',
  'rate_limited',
  'auth_required',
  'context_overflow',
  'unknown',
] as const;

export type TurnFailureKind = (typeof turnFailureKinds)[number];

export interface SessionTurnFailure {
  kind: TurnFailureKind;
  code?: string;
  detail: string;
  links?: TurnFailureLink[];
  resetsAt?: string;
  retryable: boolean;
  observedAt?: string;
  agent?: Agent;
  providerId?: string;
}

export const sessionTurnFailureSchema = z.object({
  kind: z.enum(turnFailureKinds),
  code: z.string().min(1).max(128).optional(),
  detail: z.string(),
  links: z.array(turnFailureLinkSchema).max(MAX_TURN_FAILURE_LINKS).optional(),
  resetsAt: z.string().min(1).max(100).optional(),
  retryable: z.boolean(),
  observedAt: z.string().min(1).max(100).optional(),
  agent: z.string().min(1).max(64).optional(),
  providerId: z.string().min(1).max(128).optional(),
});

export interface ClassifyTurnFailureInput {
  text?: string;
  detail?: unknown;
  links?: readonly TurnFailureLink[];
  code?: string;
  observedAt?: string;
  agent?: Agent;
  providerId?: string;
  nowMs?: number;
}

const GENERIC_TITLES = new Set(['本轮执行失败', 'turn failed', 'execution failed', 'failed']);

const QUOTA_CODES = new Set([
  'usage_limit_exceeded',
  'insufficient_quota',
  'quota_exceeded',
  'billing_hard_limit_reached',
  'credit_balance_too_low',
  'spending_limit_reached',
  'plan_limit_exceeded',
]);

const AUTH_CODES = new Set([
  'auth_required',
  'authentication_error',
  'invalid_api_key',
  'unauthorized',
  'token_expired',
  'permission_denied',
  'validation_required',
  'verification_required',
]);

const CONTEXT_CODES = new Set([
  'context_length_exceeded',
  'context_window_exceeded',
  'prompt_too_long',
  'max_tokens_exceeded',
]);

const RATE_LIMIT_CODES = new Set([
  'rate_limit_exceeded',
  'rate_limited',
  'too_many_requests',
  'overloaded_error',
]);

export function classifyTurnFailure(input: ClassifyTurnFailureInput): SessionTurnFailure {
  const refMs =
    input.nowMs ??
    (input.observedAt && Number.isFinite(Date.parse(input.observedAt))
      ? Date.parse(input.observedAt)
      : Date.now());
  const extracted: ExtractedFailureFields = { messages: [], codes: [], statuses: [] };
  if (input.code?.trim()) extracted.codes.push(input.code.trim());
  collectFailureFields(input.detail, extracted, refMs);
  const rawText = input.text?.trim() ?? '';
  const allTexts = [...extracted.messages, ...(rawText ? [rawText] : [])];
  const combined = [...extracted.codes, ...allTexts].join('\n');
  const lowerCodes = extracted.codes.map((c) => c.toLowerCase());

  let kind: TurnFailureKind = 'unknown';
  let retryable = false;

  const hasQuotaSignal =
    lowerCodes.some(
      (c) => QUOTA_CODES.has(c) || c.includes('usage_limit') || c.includes('quota'),
    ) ||
    /\b(?:usage_limit_exceeded|insufficient_quota|quota_exceeded|billing_hard_limit_reached)\b/i.test(
      combined,
    ) ||
    /you['’]ve hit your usage limit|hit your (?:plan |monthly |weekly |daily )?(?:usage )?limit|exceeded your current quota|credit balance is too low|out of (?:usage|quota|credits)|spending limit|额度已耗尽|额度不足|用量已达上限/i.test(
      combined,
    );

  const hasAuthSignal =
    lowerCodes.some((c) => AUTH_CODES.has(c)) ||
    extracted.statuses.includes(401) ||
    /\b401\b.*(?:unauthoriz|auth|invalid|expired|key|token)|invalid[\s_-]?api[\s_-]?key|authentication[\s_-]?(?:failed|required|error)|not logged in|please log in|re-authenticate|sign in again|login required|unauthorized|\b403\b.*(?:forbidden|access denied|permission|validation|verif)|validation[\s_-]?required|verification[\s_-]?required|verify your account|api key.*(?:invalid|expired|missing)|账号需要验证|登录已过期|需要重新登录|鉴权失败/i.test(
      combined,
    );

  const hasContextSignal =
    lowerCodes.some((c) => CONTEXT_CODES.has(c)) ||
    /context[\s_-]?(?:length|window)[\s_-]?exceeded|maximum context length|prompt is too long|too many tokens|token limit exceeded|上下文(?:过长|超出限制)/i.test(
      combined,
    );

  const hasRateLimitSignal =
    lowerCodes.some((c) => RATE_LIMIT_CODES.has(c)) ||
    extracted.statuses.includes(429) ||
    /\b429\b|rate[\s_-]?limit|too many requests|requests per min|\brpm\b.*limit|\btpm\b.*limit|overloaded|请求过于频繁|触发限流/i.test(
      combined,
    );

  if (hasQuotaSignal) {
    kind = 'quota_exhausted';
    retryable = false;
  } else if (hasAuthSignal) {
    kind = 'auth_required';
    retryable = false;
  } else if (hasContextSignal) {
    kind = 'context_overflow';
    retryable = false;
  } else if (hasRateLimitSignal) {
    kind = 'rate_limited';
    retryable = true;
  } else if (/\b(?:502|503|504)\b|timeout|timed out|econnreset|etimedout|network/i.test(combined)) {
    retryable = true;
  }

  const resetsAt = extracted.resetsAt ?? parseResetTimestamp(combined, refMs);
  const specificMessage = allTexts.find((item) => !GENERIC_TITLES.has(item.toLowerCase()));
  const rawDetail = specificMessage ?? allTexts[0] ?? extracted.codes[0] ?? 'Turn failed';
  const detail = sanitizeFailureDetail(rawDetail) || 'Turn failed';
  const primaryCode = extracted.codes.find((c) => /^[a-z0-9._:-]{2,64}$/i.test(c));
  const links = extractTurnFailureLinks({
    links: input.links,
    detail: input.detail,
    text: input.text,
  });

  return {
    kind,
    ...(primaryCode && { code: primaryCode }),
    detail,
    ...(links.length > 0 && { links }),
    ...(resetsAt && { resetsAt }),
    retryable,
    ...(input.observedAt && { observedAt: input.observedAt }),
    ...(input.agent && { agent: input.agent }),
    ...(input.providerId && { providerId: input.providerId }),
  };
}

/**
 * Redact secrets in `failure.detail` and sanitize/deduplicate/cap `failure.links`,
 * also opportunistically extracting safe actionable URLs embedded in `failure.detail`.
 */
export function sanitizeTurnFailure(failure: SessionTurnFailure): SessionTurnFailure {
  const detail = sanitizeFailureDetail(failure.detail) || 'Turn failed';
  const links = extractTurnFailureLinks({
    links: failure.links,
    text: failure.detail,
  });
  const { links: _rawLinks, ...rest } = failure;
  return {
    ...rest,
    detail,
    ...(links.length > 0 && { links }),
  };
}

function isStructuredTurnFailure(
  value: SessionTurnFailure | ClassifyTurnFailureInput,
): value is SessionTurnFailure {
  return (
    'kind' in value &&
    typeof value.kind === 'string' &&
    (turnFailureKinds as readonly string[]).includes(value.kind) &&
    typeof value.retryable === 'boolean' &&
    typeof value.detail === 'string'
  );
}

/**
 * Normalize either an already-classified `SessionTurnFailure` or raw classifier
 * input into a sanitized `SessionTurnFailure` with validated `http(s)` links.
 */
export function normalizeTurnFailure(
  input: SessionTurnFailure | ClassifyTurnFailureInput,
): SessionTurnFailure {
  if (isStructuredTurnFailure(input)) {
    return sanitizeTurnFailure(input);
  }
  return classifyTurnFailure(input);
}

function isFailedOutcomeMessage(message: Message): boolean {
  if (message.nativeType === 'turn/failed') return true;
  return message.presentation?.kind === 'notice' && message.presentation.status === 'failed';
}

type FailureDetailLike = Pick<Detail, 'messages' | 'session'> &
  Partial<Pick<Detail, 'turns' | 'provider' | 'replySelection'>>;

export function extractLastTurnFailure(
  detailOrMessages: FailureDetailLike | readonly Message[],
  context?: { agent?: Agent; providerId?: string; nowMs?: number },
): SessionTurnFailure | undefined {
  if (Array.isArray(detailOrMessages)) {
    const messages = detailOrMessages;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]!;
      if (isFailedOutcomeMessage(msg)) {
        const noticeDetail =
          msg.presentation?.kind === 'notice' ? msg.presentation.detail : undefined;
        const noticeLinks =
          msg.presentation?.kind === 'notice' ? msg.presentation.links : undefined;
        return classifyTurnFailure({
          text: msg.text,
          detail: noticeDetail,
          links: noticeLinks,
          observedAt: msg.completedAt ?? msg.at,
          agent: context?.agent,
          providerId: context?.providerId,
          nowMs: context?.nowMs,
        });
      }
      if (msg.role === 'user' || (msg.role === 'assistant' && !msg.presentation)) {
        return undefined;
      }
    }
    return undefined;
  }

  const input = detailOrMessages as FailureDetailLike;
  const latestTurn = input.turns?.at(-1);
  const sessionFailed = input.session.activity.state === 'failed';
  const turnFailed = latestTurn?.status === 'failed';
  if (!sessionFailed && !turnFailed) return undefined;

  const targetTurnId = turnFailed ? latestTurn?.id : undefined;
  const messages = input.messages;
  let outcome: Message | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (targetTurnId && msg.turnId && msg.turnId !== targetTurnId) {
      if (outcome) break;
      continue;
    }
    if (isFailedOutcomeMessage(msg)) {
      outcome = msg;
      break;
    }
    if (!targetTurnId && msg.role === 'user') break;
  }
  if (!outcome) return undefined;
  const noticeDetail =
    outcome.presentation?.kind === 'notice' ? outcome.presentation.detail : undefined;
  const noticeLinks =
    outcome.presentation?.kind === 'notice' ? outcome.presentation.links : undefined;
  return classifyTurnFailure({
    text: outcome.text,
    detail: noticeDetail,
    links: noticeLinks,
    observedAt: outcome.completedAt ?? outcome.at ?? input.session.updatedAt,
    agent: context?.agent ?? input.session.agent,
    providerId:
      context?.providerId ??
      input.provider ??
      input.session.provider ??
      input.replySelection?.provider,
    nowMs: context?.nowMs,
  });
}

export function extractLastFailedUserText(
  messages: readonly Message[],
  turns?: readonly TurnSummary[],
): string | undefined {
  const latestTurn = turns?.at(-1);
  const targetTurnId = latestTurn?.status === 'failed' ? latestTurn.id : undefined;
  if (targetTurnId) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]!;
      if (msg.role === 'user' && msg.turnId === targetTurnId) {
        const clean = parsePromptEnvelopes(msg.text).text.trim();
        if (clean) return clean;
      }
    }
  }
  let endIndex = messages.length - 1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isFailedOutcomeMessage(messages[i]!)) {
      endIndex = i - 1;
      break;
    }
  }
  for (let i = endIndex; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === 'user') {
      const clean = parsePromptEnvelopes(msg.text).text.trim();
      if (clean) return clean;
    }
  }
  return undefined;
}

export function attachScopedDetailFailure(
  detail: NativeDetail,
  baseSession: Session,
): Omit<NativeDetail, 'session' | 'lastFailure'> & {
  session: Session;
  lastFailure?: SessionTurnFailure;
} {
  const lastFailure = detail.lastFailure
    ? sanitizeTurnFailure(detail.lastFailure)
    : extractLastTurnFailure({
        messages: detail.messages,
        turns: detail.turns,
        session: baseSession,
        provider: baseSession.provider ?? detail.provider,
        replySelection: detail.replySelection,
      });
  const { lastFailure: _rawFailure, ...restDetail } = detail;
  return {
    ...restDetail,
    session: lastFailure ? { ...baseSession, lastFailure } : baseSession,
    ...(lastFailure && { lastFailure }),
  };
}

const LEGACY_SHARE_READ_ONLY_REASON = '当前为只读分享会话，仅可查看内容。';

/**
 * True when `access` represents an external public read-only share grant
 * (structured `share_read_only`, or legacy nodes that only supply the share
 * read-only reason text).
 */
export function isShareReadOnlyAccess(access: Access): boolean {
  if (access.mode !== 'read-only') return false;
  return (
    access.reasonCode === 'share_read_only' ||
    access.reason.trim() === LEGACY_SHARE_READ_ONLY_REASON
  );
}

/**
 * True when `access` represents an abnormal/unrecoverable read-only block
 * (e.g. native context unavailable, ownership conflict, runtime systemError,
 * missing workspace) rather than a normal in-use turn (`session_in_use`),
 * transient identity verification (`identity_pending`), read-only share grant
 * (`share_read_only`), or viewer permission ceiling (`capability_insufficient`).
 */
export function isAbnormalReadOnlyAccess(access: Access): boolean {
  if (access.mode !== 'read-only') return false;
  if (isShareReadOnlyAccess(access)) return false;
  if (access.reasonCode === 'session_in_use' || access.reasonCode === 'identity_pending') {
    return false;
  }
  if (access.reason.trim() === 'capability_insufficient') {
    return false;
  }
  return true;
}
