import {
  sanitizeFailureDetail,
  type Activity,
  type Detail,
  type Session,
  type SessionTurnFailure,
} from '@ai-pier/core';

const GENERIC_FAILURE_DIGESTS = new Set([
  '',
  '[执行失败]',
  '本轮执行失败',
  '[执行失败] 本轮执行失败',
  'turn failed',
  '[执行失败] turn failed',
  'execution failed',
  '[执行失败] execution failed',
  'failed',
  '[执行失败] failed',
  '（暂无法拉取子会话最新摘要，请查看会话详情）',
]);

function cleanInlineFailureText(value: string, maxChars: number): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export function isGenericFailureDigest(digest: string | undefined): boolean {
  if (!digest) return true;
  return GENERIC_FAILURE_DIGESTS.has(digest.trim().toLowerCase());
}

export function formatDelegationFailureSummary(failure: SessionTurnFailure): string {
  const detail = cleanInlineFailureText(sanitizeFailureDetail(failure.detail), 260);
  const parts = [`failureKind=${failure.kind}`];
  if (failure.code?.trim()) {
    parts.push(`code=${cleanInlineFailureText(failure.code, 64)}`);
  }
  if (failure.resetsAt?.trim()) {
    parts.push(`resetsAt=${cleanInlineFailureText(failure.resetsAt, 64)}`);
  }
  if (detail) {
    parts.push(`detail=${detail}`);
  }
  return `[执行失败] ${parts.join(' | ')}`;
}

export function formatCallbackFailureFields(failure: SessionTurnFailure): string[] {
  const detail = cleanInlineFailureText(sanitizeFailureDetail(failure.detail), 220);
  const fields = [`failureKind=${failure.kind}`];
  if (failure.code?.trim()) {
    fields.push(`code=${cleanInlineFailureText(failure.code, 64)}`);
  }
  if (failure.resetsAt?.trim()) {
    fields.push(`resetsAt=${cleanInlineFailureText(failure.resetsAt, 64)}`);
  }
  if (detail) {
    fields.push(`detail=${JSON.stringify(detail)}`);
  }
  return fields;
}

export function formatCallbackFailureAlerts(
  items: readonly { lastFailure?: SessionTurnFailure }[],
): string[] {
  const kinds = new Set<SessionTurnFailure['kind']>();
  for (const item of items) {
    if (item.lastFailure) kinds.add(item.lastFailure.kind);
  }
  const alerts: string[] = [];
  if (kinds.has('quota_exhausted')) {
    alerts.push(
      'failureKind=quota_exhausted：该通道额度已耗尽，请勿盲目重撞原通道，建议改派其他健康运行时/通道（如已有进展可 @原失败子会话 接力）。',
    );
  }
  if (kinds.has('rate_limited')) {
    alerts.push(
      'failureKind=rate_limited：该通道触发限流，请勿短时间反复重试，建议稍候或改派其他健康运行时/通道。',
    );
  }
  if (kinds.has('auth_required')) {
    alerts.push(
      'failureKind=auth_required：该通道鉴权失效，请改派其他健康运行时/通道或通知用户重新登录。',
    );
  }
  return alerts;
}

export function resolveActiveChildFailure(params: {
  lastChildActivity?: Activity['state'];
  detail?: Detail;
  session?: Session;
  persistedFailure?: SessionTurnFailure;
  cachedFailure?: SessionTurnFailure;
}): SessionTurnFailure | undefined {
  const { lastChildActivity, detail, session, persistedFailure, cachedFailure } = params;
  const detailFailure = detail?.lastFailure ?? detail?.session.lastFailure;
  const isFailed =
    lastChildActivity === 'failed' ||
    detail?.session.activity.state === 'failed' ||
    Boolean(detailFailure);
  if (!isFailed) return undefined;
  return detailFailure ?? session?.lastFailure ?? persistedFailure ?? cachedFailure;
}
