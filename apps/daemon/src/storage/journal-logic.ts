import { messageIdentity, normalizeIdentitySettings } from './message-identity.ts';
import { createHash, createHmac, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import type {
  IssuedSessionGrant,
  Operation,
  Receipt,
  SessionGrantSummary,
  SessionShare,
  SessionVisibility,
  ShareMode,
} from '@ai-pier/core';
import { isPermissionModeWithinCeiling, PierError, sessionTitleLimits } from '@ai-pier/core';
import {
  activeSendSnapshotFromRow,
  buildSameOperationInFlightError,
  type ActiveOperationCallerContext,
} from './send-in-progress.ts';
import { classifySendFailureCode } from './send-failure-diagnostics.ts';
import type {
  JournalDispatchScope,
  SessionIsolationMetadata,
  SessionPermissionLock,
  SetSessionIsolationInput,
  ShareGrant,
} from './types.ts';

export interface JournalSendEntry {
  session: string;
  digest: string;
  state: Operation['state'];
  result: string | null;
  created: string;
  cwd: string;
  kind: Operation['kind'];
  claim_token?: string | null;
  delivery_mode?: string | null;
  principal_id?: string | null;
  owner_instance_id?: string | null;
  lease_expires_at?: number | string | null;
}

export const journalOperationChannel = channel('ai-pier.operation');

export const UNCONFIRMED_DELIVERY_ERROR = {
  code: 'delivery_unknown',
  message: '投递已停止，未取得最终回执。请核对原会话。',
  status: 409,
} as const;

/**
 * Single source of truth for definite pre-delivery transient rejections.
 * Never include `delivery_unknown` or any error where delivery may have occurred.
 */
export const TRANSIENT_PRE_DELIVERY_JOURNAL_CODES: ReadonlySet<string> = new Set([
  'send_in_progress',
  'session_in_use',
  'device_offline',
  'broker_detached',
  'server_shutting_down',
]);

export function isTransientPreDeliveryJournalError(error: unknown): boolean {
  return error instanceof PierError && TRANSIENT_PRE_DELIVERY_JOURNAL_CODES.has(error.code);
}

export function isRetryableLegacyFailedEntry(row: JournalSendEntry): boolean {
  if (row.state !== 'failed' || !row.result) return false;
  try {
    const saved = JSON.parse(row.result) as { code?: unknown };
    return typeof saved.code === 'string' && TRANSIENT_PRE_DELIVERY_JOURNAL_CODES.has(saved.code);
  } catch {
    return false;
  }
}

export const ACCESS_LINK_LIFETIME_MS = 10 * 60 * 1000;
export const BROWSER_GRANT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
export const SHARE_TOKEN_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const PASSWORD_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
export const MAX_PASSWORD_ATTEMPTS = 20;
export const GENERATED_PASSWORD_KEY = 'generated-password-verifier';
export const ACCESS_LINK_PATTERN = '^[A-Za-z0-9_-]{43}$';
export const TOKEN_43_REGEX = /^[A-Za-z0-9_-]{43}$/;
export const SESSION_TITLE_MAX_CHARS = sessionTitleLimits.maxChars;

export function hashSecret(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function generateOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

export function deriveGeneratedPassword(token: string): string {
  return createHmac('sha256', token)
    .update('ai-pier/generated-password/v1')
    .digest('base64url')
    .slice(0, 20);
}

export function createPasswordVerifier(password: string): string {
  const salt = randomBytes(16).toString('base64url');
  const derived = scryptSync(password, salt, 32, {
    N: 32768,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
  return salt + ':' + derived.toString('base64url');
}

export function validatePermissionLockInput(
  sessionId: string,
  maxPermissionMode: string,
): { id: string; mode: string } {
  const id = sessionId.trim();
  const mode = maxPermissionMode.trim();
  if (!id || !mode) {
    throw new PierError('invalid_request', '会话标识和权限上限模式不能为空。', 400);
  }
  return { id, mode };
}

export function evaluatePermissionLockTransition(
  id: string,
  existing: { maxPermissionMode: string; lockedAt: string } | undefined,
  requestedMode: string,
  nowIso: string,
): { action: 'insert' | 'tighten' | 'unchanged'; lock: SessionPermissionLock } {
  if (!existing) {
    return {
      action: 'insert',
      lock: { sessionId: id, maxPermissionMode: requestedMode, lockedAt: nowIso },
    };
  }
  if (!isPermissionModeWithinCeiling(requestedMode, existing.maxPermissionMode)) {
    throw new PierError('permission_locked', '该会话已锁定权限上限，无法解除或提高权限等级。', 403);
  }
  if (requestedMode === existing.maxPermissionMode) {
    return {
      action: 'unchanged',
      lock: {
        sessionId: id,
        maxPermissionMode: existing.maxPermissionMode,
        lockedAt: existing.lockedAt,
      },
    };
  }
  return {
    action: 'tighten',
    lock: { sessionId: id, maxPermissionMode: requestedMode, lockedAt: nowIso },
  };
}

export function normalizeSessionIsolationInput(
  sessionId: string,
  input: SetSessionIsolationInput,
  nowIso: string,
): SessionIsolationMetadata {
  const id = sessionId.trim();
  if (!id) throw new PierError('invalid_request', '会话标识不能为空。', 400);
  const visibility: SessionVisibility = input.visibility === 'hidden' ? 'hidden' : 'normal';
  const ephemeral = input.ephemeral === true;
  const delegatedOwnerId = input.delegatedOwnerId?.trim() || undefined;
  if (delegatedOwnerId && delegatedOwnerId.length > 256) {
    throw new PierError('invalid_request', 'delegatedOwnerId 过长。', 400);
  }
  return {
    sessionId: id,
    visibility,
    ephemeral,
    ...(delegatedOwnerId && { delegatedOwnerId }),
    updatedAt: nowIso,
  };
}

export function normalizeSessionTitleInput(
  sessionId: string,
  title: string | null,
): { id: string; title: string | null } {
  const id = sessionId.trim();
  if (!id) throw new PierError('invalid_request', '会话标识不能为空。', 400);
  if (title === null) return { id, title: null };
  if (typeof title !== 'string') {
    throw new PierError('invalid_request', '会话标题必须是字符串或 null。', 400);
  }
  const normalized = title
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return { id, title: null };
  if (normalized.length > SESSION_TITLE_MAX_CHARS) {
    throw new PierError(
      'invalid_request',
      `会话标题不能超过 ${SESSION_TITLE_MAX_CHARS} 个字符。`,
      400,
    );
  }
  return { id, title: normalized };
}

export function sessionArchiveKeyBounds(scope = 'admin'): { prefix: string; upperBound: string } {
  const normalizedScope = scope.trim();
  if (!normalizedScope) throw new PierError('invalid_request', '归档作用域不能为空。', 400);
  const base = `session-archive:${encodeURIComponent(normalizedScope)}`;
  return { prefix: `${base}:`, upperBound: `${base};` };
}

export function sessionArchiveKey(sessionId: string, scope?: string): string {
  const id = sessionId.trim();
  if (!id) throw new PierError('invalid_request', '会话标识不能为空。', 400);
  return sessionArchiveKeyBounds(scope).prefix + id;
}

export function sessionIdFromArchiveKey(key: string, prefix: string): string | undefined {
  if (!key.startsWith(prefix)) return undefined;
  return key.slice(prefix.length).trim() || undefined;
}

export function mapArchivedSessionIds(
  rows: readonly { key: string }[],
  prefix: string,
): Set<string> {
  const ids = new Set<string>();
  for (const { key } of rows) {
    const id = sessionIdFromArchiveKey(key, prefix);
    if (id) ids.add(id);
  }
  return ids;
}

export function mapSessionIsolationRow(row: {
  session_id: string;
  visibility: string;
  ephemeral: number | boolean;
  delegated_owner_id: string | null;
  updated_at: string;
}): SessionIsolationMetadata {
  return {
    sessionId: row.session_id,
    visibility: row.visibility as SessionVisibility,
    ephemeral: row.ephemeral === true || row.ephemeral === 1,
    ...(row.delegated_owner_id ? { delegatedOwnerId: row.delegated_owner_id } : {}),
    updatedAt: row.updated_at,
  };
}

export function mapSessionShareRow(row: {
  id: string;
  session_id: string;
  mode: string;
  expires: number | string | null;
  created_at: string;
}): SessionShare {
  const expiresMs = row.expires === null ? null : Number(row.expires);
  return {
    id: row.id,
    sessionId: row.session_id,
    mode: row.mode as ShareMode,
    expiresAt: expiresMs === null ? null : new Date(expiresMs).toISOString(),
    createdAt: row.created_at,
  };
}

export function computeShareTokenExpiry(shareExpiresMs: number | null, nowMs: number): number {
  return shareExpiresMs === null
    ? nowMs + SHARE_TOKEN_LIFETIME_MS
    : Math.min(shareExpiresMs, nowMs + SHARE_TOKEN_LIFETIME_MS);
}

export function prepareSessionGrant(
  sessionId: string,
  mode: ShareMode = 'read-only',
  options: { ttlSeconds?: number; subject?: string } = {},
  nowMs = Date.now(),
): {
  grant: IssuedSessionGrant;
  digest: string;
  expiresMs: number;
  subject: string | null;
} {
  const ttlSeconds = options.ttlSeconds ?? 3600;
  if (!Number.isFinite(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 30 * 86400) {
    throw new PierError('invalid_request', '授权有效期需在 60 秒至 30 天之间。', 400);
  }
  const subject = options.subject?.trim() || undefined;
  if (subject && subject.length > 256) {
    throw new PierError('invalid_request', '授权主体标识过长。', 400);
  }
  const grantId = randomUUID();
  const token = generateOpaqueToken();
  const expiresMs = nowMs + Math.trunc(ttlSeconds) * 1000;
  const createdAt = new Date(nowMs).toISOString();
  return {
    grant: {
      grantId,
      token,
      sessionId,
      mode,
      ...(subject && { subject }),
      expiresAt: new Date(expiresMs).toISOString(),
      createdAt,
    },
    digest: hashSecret(token),
    expiresMs,
    subject: subject ?? null,
  };
}

export function mapShareGrantFromSessionGrantRow(row: {
  id: string;
  session_id: string;
  mode: string;
  subject: string | null;
}): ShareGrant {
  return {
    shareId: 'grant:' + row.id,
    grantId: row.id,
    sessionId: row.session_id,
    mode: row.mode as ShareMode,
    ...(row.subject ? { subject: row.subject } : {}),
  };
}

export function mapSessionGrantSummaryRow(row: {
  id: string;
  session_id: string;
  mode: string;
  subject: string | null;
  expires: number | string;
  created_at: string;
}): SessionGrantSummary {
  return {
    grantId: row.id,
    sessionId: row.session_id,
    mode: row.mode as ShareMode,
    ...(row.subject ? { subject: row.subject } : {}),
    expiresAt: new Date(Number(row.expires)).toISOString(),
    createdAt: row.created_at,
  };
}

export function computeDispatchDigest(text: string, scope: JournalDispatchScope): string {
  // The digest identifies the client request. Daemon-injected policy (notably
  // the permission mode derived from a point-in-time route probe) and dynamic
  // plugin prompt injections must not change the digest across a replay,
  // otherwise state drift turns an idempotent retry into `request_conflict`.
  // `identitySettings: null` means the client sent no settings at all;
  // `undefined` falls back to the effective scope.
  const identityText = scope.identityText ?? text;
  const identitySettings =
    scope.identitySettings === undefined ? scope.settings : scope.identitySettings;
  const normalizedSettings = normalizeIdentitySettings(identitySettings);
  const identityDelivery =
    scope.identityDelivery === undefined ? scope.delivery : scope.identityDelivery;
  return hashSecret(
    JSON.stringify([
      scope.kind,
      scope.kind === 'message' && !scope.creation ? messageIdentity(identityText) : identityText,
      ...(identityDelivery ? ['delivery', identityDelivery.mode, identityDelivery.turnId] : []),
      ...(scope.creation ? ['create', scope.cwd] : []),
      ...(scope.sourceSession ? ['fork', scope.sourceSession] : []),
      ...(scope.pierMcp ? [scope.pierMcp] : []),
      ...(scope.restrictedPluginId ? ['plugin', scope.restrictedPluginId] : []),
      ...(scope.images?.length ? [scope.images] : []),
      ...(normalizedSettings ? [normalizedSettings] : []),
    ]),
  );
}

export function assertRecallMatches(
  saved: JournalSendEntry,
  session: string,
  digest: string,
): void {
  if (saved.session !== session || saved.digest !== digest) {
    throw new PierError('request_conflict', '这个请求标识已用于另一次操作', 409);
  }
}

export function resolveRecalledEntry(
  row: JournalSendEntry,
  options?: {
    recalledId: string;
    caller?: ActiveOperationCallerContext;
    liveOwner: boolean;
  },
): Receipt {
  if (row.state === 'completed') return JSON.parse(row.result!) as Receipt;
  if (row.state === 'failed' || row.state === 'unknown') {
    const saved = JSON.parse(row.result!) as {
      code: string;
      message: string;
      status: number;
      details?: unknown;
    };
    throw new PierError(saved.code, saved.message, saved.status, undefined, saved.details);
  }
  if (options?.liveOwner) {
    throw buildSameOperationInFlightError(
      activeSendSnapshotFromRow(options.recalledId, row),
      options.caller ?? { requestId: options.recalledId },
    );
  }
  throw new PierError(
    'delivery_unknown',
    '此请求已登记，尚无最终回执。请查看原会话核对送达情况',
    409,
  );
}

/**
 * Normalize a delivery failure to the persisted/returned PierError contract.
 *
 * Typed PierErrors are preserved verbatim (including cross-realm instances).
 * Bare system errors are classified from their errno code instead of being
 * flattened into a synthetic delivery_unknown: deterministic resource
 * exhaustion and missing/unreachable runtime produce explicit 503s. Anything
 * else stays delivery_unknown/502 because the operation may have reached the
 * native runtime before the failure (post-connect resets, timeouts, protocol
 * anomalies) and must remain reconcileable without resend.
 */
export function normalizeSendFailure(cause: unknown): PierError {
  if (cause instanceof PierError) return cause;
  const code =
    cause && typeof cause === 'object'
      ? ((cause as { code?: unknown }).code as string | undefined)
      : undefined;
  switch (classifySendFailureCode(code)) {
    case 'resource_exhausted':
      return new PierError(
        'runtime_resource_exhausted',
        '系统文件监听或句柄资源不足，请检查系统配额后重试。',
        503,
      );
    case 'runtime_unavailable':
      return new PierError(
        'runtime_unavailable',
        '原生运行时无法连接或可执行文件缺失，请确认运行时已安装并启动后重试。',
        503,
      );
    case 'unknown':
    default:
      return new PierError('delivery_unknown', '原生客户端未返回可确认的结果，请核对原会话', 502);
  }
}

export function formatJournalOperation(requestId: string, row: JournalSendEntry): Operation {
  const recordedAt = row.created.includes('T') ? row.created : row.created.replace(' ', 'T') + 'Z';
  const info: Operation = {
    requestId,
    sessionId: row.session,
    cwd: row.cwd,
    kind: row.kind,
    recordedAt,
    state: row.state,
  };
  if (row.result && row.state === 'completed') info.receipt = JSON.parse(row.result) as Receipt;
  if (row.result && (row.state === 'failed' || row.state === 'unknown')) {
    info.error = JSON.parse(row.result) as NonNullable<Operation['error']>;
  }
  return info;
}

export function attentionDismissalsKey(scope = 'admin'): string {
  return scope === 'admin' ? 'attention_dismissals' : `attention_dismissals:${scope}`;
}

export function attentionDismissalsRevisionKey(scope = 'admin'): string {
  return scope === 'admin' ? 'attention_dismissals_rev' : `attention_dismissals_rev:${scope}`;
}

export function parseAttentionDismissalsRevision(raw: string | undefined): number {
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function parseAttentionDismissals(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k === 'string' && typeof v === 'string' && k && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function trimAttentionDismissals(map: Record<string, string>): Record<string, string> {
  const entries = Object.entries(map)
    .sort((a, b) => b[1].localeCompare(a[1]))
    .slice(0, 500);
  return Object.fromEntries(entries);
}

export function mergeAttentionDismissals(
  current: Record<string, string>,
  items: readonly { sessionId: string; updatedAt: string }[],
): Record<string, string> {
  const next = { ...current };
  for (const item of items) {
    if (!item.sessionId || !item.updatedAt) continue;
    const existing = next[item.sessionId];
    if (!existing || item.updatedAt > existing) {
      next[item.sessionId] = item.updatedAt;
    }
  }
  return trimAttentionDismissals(next);
}

export function removeAttentionDismissals(
  current: Record<string, string>,
  sessionIds?: readonly string[],
): Record<string, string> {
  if (!sessionIds || sessionIds.length === 0) return {};
  const next = { ...current };
  for (const id of sessionIds) {
    delete next[id];
  }
  return trimAttentionDismissals(next);
}
