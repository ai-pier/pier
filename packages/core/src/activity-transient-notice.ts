import type { Activity } from './index.ts';
import { sanitizeFailureDetail } from './turn-failure-parse.ts';

/**
 * Runtime-neutral classification of non-blocking transient conditions observed
 * while an active turn is still running (e.g. upstream reconnects or rate limits).
 */
export const activityTransientNoticeKinds = [
  'retrying',
  'upstream_error',
  'rate_limited',
  'auth_issue',
  'warning',
] as const;

export type ActivityTransientNoticeKind = (typeof activityTransientNoticeKinds)[number];

export interface ActivityTransientNotice {
  kind: ActivityTransientNoticeKind;
  message: string;
  attempt?: number;
  at?: string;
}

export const TRANSIENT_NOTICE_MAX_MESSAGE_CHARS = 240;
export const TRANSIENT_NOTICE_MAX_ATTEMPT = 1_000_000;
const TRANSIENT_NOTICE_MAX_AT_CHARS = 100;

const EXTRA_SECRET_KEY_VALUE_RE =
  /\b(x[_-]?api[_-]?key|apikey|id[_-]?token|session[_-]?token|oauth[_-]?token|token|client[_-]?secret|credential|credentials)\s*([:=])\s*(?:\[REDACTED\]|[^\s,;'"}\]\)\&#]+)/gi;
const EXTRA_QUOTED_SECRET_RE =
  /(['"]?\b(?:x[_-]?api[_-]?key|apikey|id[_-]?token|session[_-]?token|oauth[_-]?token|token|client[_-]?secret|credential|credentials)\b['"]?\s*[:=]\s*)(['"])((?:\\.|[^'"\\])+)\2/gi;
const BASIC_AUTH_RE = /\bBasic\s+[A-Za-z0-9+/=]{8,}\b/gi;
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

export function isActivityTransientNoticeKind(
  value: unknown,
): value is ActivityTransientNoticeKind {
  return (
    typeof value === 'string' && (activityTransientNoticeKinds as readonly string[]).includes(value)
  );
}

function clampTextWithoutLoneSurrogate(text: string, maxChars: number): string {
  const limit = Math.max(16, Math.floor(maxChars));
  if (text.length <= limit) return text;
  let end = limit - 1;
  if (end > 0) {
    const unit = text.charCodeAt(end - 1);
    if (unit >= 0xd800 && unit <= 0xdbff) end -= 1;
  }
  return text.slice(0, end).trimEnd() + '…';
}

function sanitizeTransientNoticeMessage(
  raw: string,
  maxChars = TRANSIENT_NOTICE_MAX_MESSAGE_CHARS,
): string {
  const limit = Math.max(16, Math.floor(maxChars));
  // Redact Basic auth, raw JWTs, and extended key/token pairs before sanitizeFailureDetail
  // so patterns like `Authorization: Basic <b64>` do not lose the `Basic` prefix before redaction.
  const preRedacted = raw
    .replace(BASIC_AUTH_RE, 'Basic [REDACTED]')
    .replace(JWT_TOKEN_RE, '[REDACTED]')
    .replace(EXTRA_QUOTED_SECRET_RE, '$1$2[REDACTED]$2')
    .replace(EXTRA_SECRET_KEY_VALUE_RE, '$1$2[REDACTED]');
  const sanitized = sanitizeFailureDetail(preRedacted, Math.max(limit * 4, 1024));
  if (!sanitized) return '';
  return clampTextWithoutLoneSurrogate(sanitized, limit);
}

function sanitizeTransientNoticeAttempt(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) return undefined;
  return Math.min(raw, TRANSIENT_NOTICE_MAX_ATTEMPT);
}

function sanitizeTransientNoticeAt(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > TRANSIENT_NOTICE_MAX_AT_CHARS) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return Number.isNaN(Date.parse(trimmed)) ? undefined : trimmed;
}

/**
 * Validate and sanitize a transient runtime notice:
 * - Requires a known neutral `kind` and non-empty message.
 * - Redacts credentials, tokens, URL userinfo/secrets, and control characters via `sanitizeFailureDetail`.
 * - Enforces bounded UTF-16 length (default ≤ 240 chars) without splitting surrogate pairs.
 * - Keeps `attempt` only when it is a positive integer (clamped to wire ceiling).
 * - Keeps `at` only when it is a valid bounded timestamp string.
 */
export function sanitizeActivityTransientNotice(
  raw: unknown,
  maxMessageChars = TRANSIENT_NOTICE_MAX_MESSAGE_CHARS,
): ActivityTransientNotice | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const candidate = raw as {
    kind?: unknown;
    message?: unknown;
    attempt?: unknown;
    at?: unknown;
  };
  if (!isActivityTransientNoticeKind(candidate.kind)) return undefined;
  if (typeof candidate.message !== 'string') return undefined;
  const message = sanitizeTransientNoticeMessage(candidate.message, maxMessageChars);
  if (!message) return undefined;
  const attempt = sanitizeTransientNoticeAttempt(candidate.attempt);
  const at = sanitizeTransientNoticeAt(candidate.at);
  return {
    kind: candidate.kind,
    message,
    ...(attempt !== undefined && { attempt }),
    ...(at !== undefined && { at }),
  };
}

/**
 * Return the sanitized transient notice ONLY when `activity.state === 'running'`.
 * Any terminal or non-running state (`idle`, `failed`, `interrupted`, `waiting-*`, `unknown`)
 * always resolves to `undefined` so stale retry notices never linger after recovery or exit.
 */
export function normalizeActivityTransientNotice(
  activity: Pick<Activity, 'state' | 'transientNotice'> | undefined | null,
): ActivityTransientNotice | undefined {
  if (!activity || activity.state !== 'running') return undefined;
  return sanitizeActivityTransientNotice(activity.transientNotice);
}

/** Fast structural equality for two transient notices. */
export function isSameTransientNotice(
  a?: ActivityTransientNotice | null,
  b?: ActivityTransientNotice | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.message === b.message && a.attempt === b.attempt && a.at === b.at;
}

/**
 * Enforce the `transientNotice` lifecycle invariant on an `Activity` object:
 * - While `state === 'running'`, replaces raw `transientNotice` with its sanitized form (or omits if invalid).
 * - Outside `state === 'running'`, strips any lingering `transientNotice`.
 * - Preserves the original object reference when already canonical.
 */
export function applyActivityTransientNotice<
  A extends { state: Activity['state']; transientNotice?: ActivityTransientNotice },
>(activity: A): A {
  const normalized = normalizeActivityTransientNotice(activity);
  const hasRawKey = Object.hasOwn(activity, 'transientNotice');
  if (normalized === undefined) {
    if (!hasRawKey) return activity;
    const { transientNotice: _omitted, ...rest } = activity;
    return rest as A;
  }
  if (isSameTransientNotice(activity.transientNotice, normalized)) {
    return activity;
  }
  return { ...activity, transientNotice: normalized };
}

/**
 * Stable change signature for a transient notice so event observation and
 * catalog fast-paths detect appearance, attempt increments, message changes,
 * and clearance while `activity.state` remains `'running'`.
 */
export function transientNoticeSignature(notice?: ActivityTransientNotice | null): string {
  const clean = sanitizeActivityTransientNotice(notice);
  if (!clean) return '';
  return [clean.kind, clean.message, clean.attempt ?? '', clean.at ?? ''].join('\u001f');
}
