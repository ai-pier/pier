import {
  normalizeActivityTransientNotice,
  type Activity,
  type ActivityTransientNoticeKind,
} from '@ai-pier/core';
import { resolveWaitLocale, type WaitLocale } from './waiting-presentation.ts';

export type TransientNoticeTone = 'warning' | 'danger';

export interface TransientNoticePresentation {
  kind: ActivityTransientNoticeKind;
  tone: TransientNoticeTone;
  /** Primary localized headline, e.g. `上游连接超时，正在重试（第 3 次）`. */
  headline: string;
  /** Compact localized label for header/sidebar badges, e.g. `重试中 (#3)`. */
  badgeLabel: string;
  /** Sanitized detail message from the runtime when distinct from `headline`. */
  detail?: string;
  attempt?: number;
  at?: string;
  /** Full accessible tooltip combining headline and sanitized detail. */
  tooltip: string;
}

const TIMEOUT_HINT_RE = /\b(?:timed?\s*out|timeout|etimedout|deadline\s+exceeded)\b|超时/i;

function formatHeadline(
  kind: ActivityTransientNoticeKind,
  message: string,
  attempt: number | undefined,
  locale: WaitLocale,
): string {
  const zhAttempt = attempt !== undefined ? `（第 ${attempt} 次）` : '';
  const enAttempt = attempt !== undefined ? ` (attempt ${attempt})` : '';
  switch (kind) {
    case 'retrying': {
      const isTimeout = TIMEOUT_HINT_RE.test(message);
      if (locale === 'en') {
        return isTimeout
          ? `Upstream connection timed out, retrying${enAttempt}`
          : `Upstream request failed, retrying${enAttempt}`;
      }
      return isTimeout
        ? `上游连接超时，正在重试${zhAttempt}`
        : `上游连接异常，正在重试${zhAttempt}`;
    }
    case 'rate_limited':
      return locale === 'en'
        ? `Upstream rate limited, retrying${enAttempt}`
        : `上游触发限流，正在重试${zhAttempt}`;
    case 'auth_issue':
      return locale === 'en'
        ? `Upstream authentication issue${enAttempt}`
        : `上游鉴权异常${zhAttempt}`;
    case 'upstream_error':
      return locale === 'en' ? `Upstream service error${enAttempt}` : `上游服务异常${zhAttempt}`;
    case 'warning':
      return locale === 'en' ? `Runtime notice${enAttempt}` : `运行提示${zhAttempt}`;
  }
}

function formatBadgeLabel(
  kind: ActivityTransientNoticeKind,
  attempt: number | undefined,
  locale: WaitLocale,
): string {
  const suffix = attempt !== undefined ? ` (#${attempt})` : '';
  switch (kind) {
    case 'retrying':
      return (locale === 'en' ? 'Retrying' : '重试中') + suffix;
    case 'rate_limited':
      return (locale === 'en' ? 'Rate limited' : '限流重试') + suffix;
    case 'auth_issue':
      return locale === 'en' ? 'Auth issue' : '鉴权异常';
    case 'upstream_error':
      return (locale === 'en' ? 'Upstream error' : '上游异常') + suffix;
    case 'warning':
      return locale === 'en' ? 'Warning' : '运行提示';
  }
}

/**
 * Project a running session's optional `activity.transientNotice` into localized,
 * non-blocking UI copy. Returns `undefined` whenever `activity.state !== 'running'`
 * or no valid sanitized notice is present.
 */
export function transientNoticePresentation(
  activity: Pick<Activity, 'state' | 'transientNotice'> | undefined | null,
  locale: WaitLocale = resolveWaitLocale(),
): TransientNoticePresentation | undefined {
  const notice = normalizeActivityTransientNotice(activity);
  if (!notice) return undefined;
  const tone: TransientNoticeTone = notice.kind === 'auth_issue' ? 'danger' : 'warning';
  const headline = formatHeadline(notice.kind, notice.message, notice.attempt, locale);
  const badgeLabel = formatBadgeLabel(notice.kind, notice.attempt, locale);
  const detail = notice.message && notice.message !== headline ? notice.message : undefined;
  const tooltip = detail ? `${headline} · ${detail}` : headline;
  return {
    kind: notice.kind,
    tone,
    headline,
    badgeLabel,
    ...(detail !== undefined && { detail }),
    ...(notice.attempt !== undefined && { attempt: notice.attempt }),
    ...(notice.at !== undefined && { at: notice.at }),
    tooltip,
  };
}
