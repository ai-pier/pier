import {
  isAbnormalReadOnlyAccess,
  type ChannelQuotaExhaustion,
  type CreateCatalogChannel,
  type Detail,
  type SessionTurnFailure,
} from '@ai-pier/core';
import { cleanMentionTitle } from './mention-text.ts';

export const CONTINUE_PROMPT_MAX_CHARS = 64_000;
export const CONTINUE_CWD_MAX_CHARS = 4096;

export function formatResetTimeLabel(resetsAt: string | undefined): string | undefined {
  if (!resetsAt) return undefined;
  const parsed = new Date(resetsAt);
  if (Number.isNaN(parsed.getTime())) return undefined;
  const month = String(parsed.getMonth() + 1).padStart(2, '0');
  const day = String(parsed.getDate()).padStart(2, '0');
  const hours = String(parsed.getHours()).padStart(2, '0');
  const minutes = String(parsed.getMinutes()).padStart(2, '0');
  return `${month}/${day} ${hours}:${minutes}`;
}

export interface FormattedFailureSummary {
  tone: 'danger' | 'attention';
  headline: string;
  detail?: string;
}

export function formatFailureSummary(
  failure: SessionTurnFailure,
  isEn: boolean,
): FormattedFailureSummary {
  const resetLabel = formatResetTimeLabel(failure.resetsAt);
  switch (failure.kind) {
    case 'quota_exhausted':
      return {
        tone: 'attention',
        headline: resetLabel
          ? isEn
            ? `Quota exhausted · Resets ~${resetLabel}`
            : `额度已耗尽 · 预计 ${resetLabel} 恢复`
          : isEn
            ? 'Quota exhausted'
            : '额度已耗尽',
        detail: failure.detail,
      };
    case 'rate_limited':
      return {
        tone: 'attention',
        headline: resetLabel
          ? isEn
            ? `Rate limited · Retry ~${resetLabel}`
            : `请求触发限流 · 预计 ${resetLabel} 恢复`
          : isEn
            ? 'Rate limited'
            : '请求触发限流',
        detail: failure.detail,
      };
    case 'auth_required':
      return {
        tone: 'danger',
        headline: isEn ? 'Authentication required' : '鉴权失效，需要重新登录或切换通道',
        detail: failure.detail,
      };
    case 'context_overflow':
      return {
        tone: 'attention',
        headline: isEn ? 'Context window limit reached' : '上下文长度超出上限',
        detail: failure.detail,
      };
    default:
      return {
        tone: 'danger',
        headline: isEn ? 'Turn failed' : '本轮执行失败',
        detail: failure.detail,
      };
  }
}

export function isChannelExhaustedNow(
  exhaustion: ChannelQuotaExhaustion | undefined,
  nowMs = Date.now(),
): boolean {
  if (!exhaustion) return false;
  const expiresMs = Date.parse(exhaustion.expiresAt);
  if (Number.isFinite(expiresMs) && expiresMs <= nowMs) return false;
  if (exhaustion.resetsAt) {
    const resetMs = Date.parse(exhaustion.resetsAt);
    if (Number.isFinite(resetMs) && resetMs <= nowMs) return false;
  }
  return true;
}

export function pickDefaultContinueChannel(
  channels: readonly CreateCatalogChannel[],
  current: { agent: string; providerId: string },
  nowMs = Date.now(),
): CreateCatalogChannel | undefined {
  if (channels.length === 0) return undefined;
  const isCurrent = (ch: CreateCatalogChannel) =>
    ch.agent === current.agent && ch.providerId === current.providerId;
  const healthy = channels.filter((ch) => !isChannelExhaustedNow(ch.exhaustion, nowMs));
  const healthyOther = healthy.filter((ch) => !isCurrent(ch));
  if (healthyOther.length > 0) {
    return (
      healthyOther.find((ch) => ch.agent !== current.agent && ch.isDefaultGateway) ??
      healthyOther.find((ch) => ch.agent !== current.agent) ??
      healthyOther.find((ch) => ch.isDefaultGateway) ??
      healthyOther[0]
    );
  }
  if (healthy.length > 0) return healthy[0];
  return channels.find((ch) => !isCurrent(ch)) ?? channels[0];
}

export function buildContinuePromptText(params: {
  sourceTitle?: string;
  sourceSessionId: string;
  failure?: SessionTurnFailure;
  instruction?: string;
  isEn: boolean;
}): string {
  const title = cleanMentionTitle(params.sourceTitle?.trim() || params.sourceSessionId);
  const reason = params.failure
    ? formatFailureSummary(params.failure, params.isEn).headline
    : params.isEn
      ? 'previous session interrupted or unavailable'
      : '原会话受阻需要接续';
  const lead = params.isEn
    ? `Continue the work from @${title} (${reason}). Preserve existing context and goals without repeating completed steps.`
    : `请接续 @${title} 的工作（接续原因：${reason}），沿用既有上下文与目标，不要重复已完成的步骤。`;
  const instruction = params.instruction?.trim();
  if (!instruction) return lead;
  return params.isEn
    ? `${lead}\n\nUnfinished request to continue:\n${instruction}`
    : `${lead}\n\n需要继续完成的指令：\n${instruction}`;
}

export function validateContinueSubmission(params: {
  promptText: string;
  cwd: string;
  isEn: boolean;
}): string | undefined {
  const trimmedCwd = params.cwd.trim();
  if (!trimmedCwd || params.cwd.length > CONTINUE_CWD_MAX_CHARS) {
    return params.isEn
      ? `Working directory path must be between 1 and ${CONTINUE_CWD_MAX_CHARS} characters.`
      : `工作目录路径长度需在 1 到 ${CONTINUE_CWD_MAX_CHARS} 字符之间，请调整目录后重试。`;
  }
  if (params.promptText.length > CONTINUE_PROMPT_MAX_CHARS) {
    return params.isEn
      ? `Continuation prompt is ${params.promptText.length} characters, exceeding the ${CONTINUE_PROMPT_MAX_CHARS}-character limit. Shorten the editable instruction and try again.`
      : `续跑指令总长度为 ${params.promptText.length} 字符，超过 ${CONTINUE_PROMPT_MAX_CHARS} 字符上限，请精简下方可编辑指令后重试。`;
  }
  return undefined;
}

export function shouldShowComposerEscapeStrip({
  detail,
  readOnly,
  questionsExpanded,
}: {
  detail: Detail;
  readOnly: boolean;
  questionsExpanded: boolean;
}): boolean {
  if (readOnly && !questionsExpanded) return false;
  const state = detail.session.activity.state;
  return (
    questionsExpanded ||
    state === 'waiting-approval' ||
    state === 'waiting-input' ||
    state === 'failed' ||
    state === 'unknown' ||
    Boolean(detail.lastFailure ?? detail.session.lastFailure) ||
    Boolean(detail.approvals?.length) ||
    Boolean(detail.staleApproval) ||
    isAbnormalReadOnlyAccess(detail.access)
  );
}

export function shouldShowReadOnlyEscapeActions({
  detail,
  canEscapeFork,
  explained,
}: {
  detail: Detail;
  canEscapeFork: boolean;
  explained: boolean;
}): boolean {
  const state = detail.session.activity.state;
  const stalledOrBroken =
    state === 'waiting-approval' ||
    state === 'waiting-input' ||
    state === 'failed' ||
    state === 'unknown' ||
    Boolean(detail.lastFailure ?? detail.session.lastFailure) ||
    Boolean(detail.approvals?.length) ||
    Boolean(detail.staleApproval);
  if (stalledOrBroken) return true;
  if (!isAbnormalReadOnlyAccess(detail.access)) return false;
  if (canEscapeFork) return true;
  if (explained) return false;
  return true;
}
