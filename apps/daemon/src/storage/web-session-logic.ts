import { randomUUID } from 'node:crypto';
import { generateOpaqueToken, hashSecret } from './journal-logic.ts';

export type WebSessionAuthMethod = 'invite' | 'password' | 'local_approval' | 'migrated';

export const WEB_SESSION_ACCESS_TTL_MS = 30 * 60 * 1000;
export const WEB_SESSION_REFRESH_SLIDING_MS = 30 * 24 * 60 * 60 * 1000;
export const WEB_SESSION_REFRESH_ABSOLUTE_MS = 90 * 24 * 60 * 60 * 1000;
export const WEB_SESSION_REFRESH_GRACE_MS = 30 * 1000;
export const WEB_SESSION_REVOKED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const WEB_SESSION_MAX_ACTIVE = 200;
export const WEB_SESSION_COOKIE_NAME = 'pier_refresh';
export const WEB_SESSION_COOKIE_MAX_AGE_SECONDS = Math.floor(WEB_SESSION_REFRESH_SLIDING_MS / 1000);

export interface IssuedWebSession {
  readonly sessionId: string;
  readonly accessToken: string;
  readonly accessExpiresAt: string;
  readonly refreshToken: string;
  readonly refreshExpiresAt: string;
  readonly refreshMaxAgeSeconds: number;
  readonly authMethod: WebSessionAuthMethod;
  readonly deviceLabel: string;
}

export interface RefreshedWebSession {
  readonly sessionId: string;
  readonly accessToken: string;
  readonly accessExpiresAt: string;
  /**
   * Present when the server must set `pier_refresh` — either on fresh rotation (`rotated: true`)
   * or when healing a client that replayed `prev_refresh_digest` inside the 30s grace window.
   */
  readonly refreshToken?: string;
  readonly refreshExpiresAt: string;
  readonly refreshMaxAgeSeconds?: number;
  readonly authMethod: WebSessionAuthMethod;
  readonly deviceLabel: string;
  readonly rotated: boolean;
}

export interface ResolvedWebSessionAccess {
  readonly id: string;
  readonly authMethod: WebSessionAuthMethod;
}

export interface WebSessionSummary {
  readonly id: string;
  readonly authMethod: WebSessionAuthMethod;
  readonly deviceLabel: string;
  readonly createdAt: string;
  readonly lastUsedAt: string;
  readonly accessExpiresAt: string;
  readonly refreshExpiresAt: string;
  readonly current: boolean;
}

export type WebSessionRow = {
  readonly id: string;
  readonly refresh_digest: string;
  readonly prev_refresh_digest: string | null;
  readonly prev_grace_until: number | string | null;
  readonly access_digest: string;
  readonly prev_access_digest: string | null;
  readonly prev_access_expires: number | string | null;
  readonly auth_method: string;
  readonly device_label: string;
  readonly created_at: number | string;
  readonly last_used_at: number | string;
  readonly access_expires: number | string;
  readonly refresh_expires: number | string;
  readonly revoked_at: number | string | null;
  readonly refresh_confirmed?: number | boolean | null;
};

export type WebSessionSummaryRow = {
  readonly id: string;
  readonly auth_method: string;
  readonly device_label: string;
  readonly created_at: number | string;
  readonly last_used_at: number | string;
  readonly access_expires: number | string;
  readonly refresh_expires: number | string;
};

export type WebSessionRefreshFailureKind = 'revoked' | 'expired' | 'stale_rotation' | 'unknown';

export interface WebSessionStore {
  issue(authMethod: WebSessionAuthMethod, deviceLabel?: string): Promise<IssuedWebSession>;
  refresh(refreshToken: string, deviceLabel?: string): Promise<RefreshedWebSession | undefined>;
  inspectRefreshFailure?(refreshToken: string): Promise<WebSessionRefreshFailureKind>;
  resolveAccess(accessToken: string): Promise<ResolvedWebSessionAccess | undefined>;
  isActive(sessionId: string): Promise<boolean>;
  revokeByRefresh(refreshToken: string): Promise<string | undefined>;
  revokeByAccess(accessToken: string): Promise<string | undefined>;
  revokeById(sessionId: string): Promise<string | undefined>;
  list(currentSessionId?: string): Promise<WebSessionSummary[]>;
  pruneExpired(): Promise<number>;
}

export interface CachedGraceAccess {
  readonly accessToken: string;
  readonly accessDigest: string;
  readonly accessExpiresMs: number;
  readonly refreshToken?: string;
  readonly refreshDigest?: string;
  readonly graceUntilMs: number;
}

const MAX_GRACE_CACHE_ENTRIES = 256;

/**
 * Bounded process-local ephemeral cache holding only the active access token during
 * a session's 30s refresh grace window so 3+ concurrent tabs receive identical valid
 * tokens without overwriting `access_digest`/`prev_access_digest` or chain-rotating.
 * Never persisted to disk or database, and purged immediately upon session revocation.
 */
export class WebSessionGraceCache {
  private readonly entries = new Map<string, CachedGraceAccess>();

  get(sessionId: string, nowMs: number): CachedGraceAccess | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) return undefined;
    if (entry.graceUntilMs <= nowMs || entry.accessExpiresMs <= nowMs) {
      this.entries.delete(sessionId);
      return undefined;
    }
    return entry;
  }

  set(sessionId: string, entry: CachedGraceAccess, nowMs: number): void {
    this.entries.delete(sessionId);
    if (entry.graceUntilMs <= nowMs || entry.accessExpiresMs <= nowMs) return;
    if (this.entries.size >= MAX_GRACE_CACHE_ENTRIES) {
      for (const [key, value] of this.entries) {
        if (value.graceUntilMs <= nowMs || value.accessExpiresMs <= nowMs) {
          this.entries.delete(key);
        }
      }
      while (this.entries.size >= MAX_GRACE_CACHE_ENTRIES) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(sessionId, entry);
  }

  delete(sessionId: string): void {
    this.entries.delete(sessionId);
  }

  clear(): void {
    this.entries.clear();
  }
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g;

/**
 * Produce a compact, privacy-preserving browser/OS summary from User-Agent.
 * Never persists raw User-Agent strings, versions, IP addresses, or tokens.
 */
export function summarizeDeviceLabel(userAgent: string | string[] | undefined): string {
  const raw = Array.isArray(userAgent) ? userAgent[0] : userAgent;
  if (typeof raw !== 'string') return 'Browser';
  const ua = raw.replace(CONTROL_CHARS, ' ').trim();
  if (!ua) return 'Browser';

  let browser = 'Browser';
  if (/\bEdg(?:A|iOS)?\//i.test(ua)) browser = 'Edge';
  else if (/\bOPR\/|\bOpera\b/i.test(ua)) browser = 'Opera';
  else if (/\bFxiOS\/|\bFirefox\//i.test(ua)) browser = 'Firefox';
  else if (/\bCriOS\/|\bChrome\//i.test(ua)) browser = 'Chrome';
  else if (/\bChromium\//i.test(ua)) browser = 'Chromium';
  else if (/\bSafari\//i.test(ua)) browser = 'Safari';

  let os = '';
  if (/\biPhone\b|\biPad\b|\biPod\b/i.test(ua)) os = 'iOS';
  else if (/\bAndroid\b/i.test(ua)) os = 'Android';
  else if (/\bMacintosh\b|\bMac OS X\b/i.test(ua)) os = 'macOS';
  else if (/\bWindows\b/i.test(ua)) os = 'Windows';
  else if (/\bLinux\b/i.test(ua)) os = 'Linux';

  return os ? `${browser} · ${os}` : browser;
}

export function normalizeStoredDeviceLabel(label: string | undefined): string {
  if (typeof label !== 'string') return 'Browser';
  const cleaned = label.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Browser';
  return cleaned.slice(0, 64);
}

export function computeWebSessionRefreshExpiry(createdAtMs: number, nowMs: number): number {
  return Math.min(
    nowMs + WEB_SESSION_REFRESH_SLIDING_MS,
    createdAtMs + WEB_SESSION_REFRESH_ABSOLUTE_MS,
  );
}

export function computeWebSessionCookieMaxAge(refreshExpiresMs: number, nowMs: number): number {
  const remainingSec = Math.floor((refreshExpiresMs - nowMs) / 1000);
  if (remainingSec <= 0) return 0;
  return Math.min(WEB_SESSION_COOKIE_MAX_AGE_SECONDS, remainingSec);
}

export function prepareNewWebSession(
  authMethod: WebSessionAuthMethod,
  deviceLabel: string | undefined,
  nowMs: number,
): {
  readonly session: IssuedWebSession;
  readonly refreshDigest: string;
  readonly accessDigest: string;
  readonly createdAtMs: number;
  readonly accessExpiresMs: number;
  readonly refreshExpiresMs: number;
} {
  const sessionId = randomUUID();
  const refreshToken = generateOpaqueToken();
  const accessToken = generateOpaqueToken();
  const normalizedLabel = normalizeStoredDeviceLabel(deviceLabel);
  const accessExpiresMs = nowMs + WEB_SESSION_ACCESS_TTL_MS;
  const refreshExpiresMs = computeWebSessionRefreshExpiry(nowMs, nowMs);
  return {
    session: {
      sessionId,
      accessToken,
      accessExpiresAt: new Date(accessExpiresMs).toISOString(),
      refreshToken,
      refreshExpiresAt: new Date(refreshExpiresMs).toISOString(),
      refreshMaxAgeSeconds: computeWebSessionCookieMaxAge(refreshExpiresMs, nowMs),
      authMethod,
      deviceLabel: normalizedLabel,
    },
    refreshDigest: hashSecret(refreshToken),
    accessDigest: hashSecret(accessToken),
    createdAtMs: nowMs,
    accessExpiresMs,
    refreshExpiresMs,
  };
}

export function mapWebSessionSummaryRow(
  row: WebSessionSummaryRow,
  currentSessionId?: string,
): WebSessionSummary {
  return {
    id: row.id,
    authMethod: row.auth_method as WebSessionAuthMethod,
    deviceLabel: row.device_label || 'Browser',
    createdAt: new Date(Number(row.created_at)).toISOString(),
    lastUsedAt: new Date(Number(row.last_used_at)).toISOString(),
    accessExpiresAt: new Date(Number(row.access_expires)).toISOString(),
    refreshExpiresAt: new Date(Number(row.refresh_expires)).toISOString(),
    current: Boolean(currentSessionId && row.id === currentSessionId),
  };
}

export interface PreparedRefreshRotation {
  readonly rotated: boolean;
  readonly reusedAccess: boolean;
  readonly nextRefreshDigest: string;
  readonly prevRefreshDigest: string | null;
  readonly prevGraceUntil: number | null;
  readonly nextRefreshConfirmed: boolean;
  readonly nextAccessDigest: string;
  readonly prevAccessDigest: string | null;
  readonly prevAccessExpires: number | null;
  readonly nextAccessExpiresMs: number;
  readonly nextRefreshExpiresMs: number;
  readonly nextDeviceLabel: string;
  readonly result: RefreshedWebSession;
}

/**
 * Pure state-transition math for `web_sessions` refresh rotation, 30s concurrent-tab grace,
 * and confirmed-commit recovery for lost `Set-Cookie` responses:
 * - While `prev_grace_until > nowMs`, concurrent refreshes avoid chain-rotating `refresh_digest`
 *   and reuse the cached active access token; if a caller still presents `prev_refresh_digest`,
 *   re-emit the cached current `refreshToken` so dropped mobile/PWA `Set-Cookie` responses heal
 *   immediately (or recover via rotation if the process restarted while unconfirmed).
 * - If a rotation was never confirmed by the client (`refresh_confirmed = false`), presenting
 *   `prev_refresh_digest` after the 30s grace window recovers cleanly instead of stranding the
 *   user at the password gate. Once the client presents the new `refresh_digest`,
 *   `refresh_confirmed` flips to `true` and stale `prev_refresh_digest` replays after the 30s
 *   grace window are strictly rejected.
 */
export function computeWebSessionRefreshTransition(
  row: WebSessionRow,
  presentedDigest: string,
  deviceLabel: string | undefined,
  nowMs: number,
  cachedGrace?: CachedGraceAccess,
): PreparedRefreshRotation | undefined {
  if (row.revoked_at !== null) return undefined;
  const createdAtMs = Number(row.created_at);
  const currentRefreshExpiresMs = Number(row.refresh_expires);
  const absoluteCeilingMs = createdAtMs + WEB_SESSION_REFRESH_ABSOLUTE_MS;
  if (currentRefreshExpiresMs <= nowMs || absoluteCeilingMs <= nowMs) return undefined;

  const authMethod = row.auth_method as WebSessionAuthMethod;
  const currentAccessExpiresMs = Number(row.access_expires);
  const isRefreshConfirmed =
    row.refresh_confirmed === undefined || row.refresh_confirmed === null
      ? true
      : Boolean(row.refresh_confirmed);
  const graceUntilMs = row.prev_grace_until === null ? 0 : Number(row.prev_grace_until);
  const withinGrace = graceUntilMs > nowMs;
  const matchesCurrentRefresh = row.refresh_digest === presentedDigest;
  const matchesPrevRefresh = row.prev_refresh_digest === presentedDigest;
  const matchesPrevRefreshInGrace = matchesPrevRefresh && withinGrace;
  const matchesPrevRefreshUnconfirmed = matchesPrevRefresh && !isRefreshConfirmed;

  if (!matchesCurrentRefresh && !matchesPrevRefreshInGrace && !matchesPrevRefreshUnconfirmed) {
    return undefined;
  }

  if (withinGrace && (matchesCurrentRefresh || matchesPrevRefreshInGrace)) {
    const existingLabel = row.device_label || 'Browser';
    const hasWarmCachedRefresh = Boolean(
      cachedGrace &&
      cachedGrace.graceUntilMs > nowMs &&
      cachedGrace.refreshToken &&
      cachedGrace.refreshDigest === row.refresh_digest,
    );
    const canReuseCachedAccess = Boolean(
      cachedGrace &&
      cachedGrace.graceUntilMs > nowMs &&
      cachedGrace.accessDigest === row.access_digest &&
      currentAccessExpiresMs > nowMs,
    );

    if (matchesCurrentRefresh) {
      if (canReuseCachedAccess && cachedGrace) {
        return {
          rotated: false,
          reusedAccess: true,
          nextRefreshDigest: row.refresh_digest,
          prevRefreshDigest: row.prev_refresh_digest,
          prevGraceUntil: graceUntilMs,
          nextRefreshConfirmed: true,
          nextAccessDigest: row.access_digest,
          prevAccessDigest: row.prev_access_digest,
          prevAccessExpires:
            row.prev_access_expires === null ? null : Number(row.prev_access_expires),
          nextAccessExpiresMs: currentAccessExpiresMs,
          nextRefreshExpiresMs: currentRefreshExpiresMs,
          nextDeviceLabel: existingLabel,
          result: {
            sessionId: row.id,
            accessToken: cachedGrace.accessToken,
            accessExpiresAt: new Date(currentAccessExpiresMs).toISOString(),
            refreshExpiresAt: new Date(currentRefreshExpiresMs).toISOString(),
            authMethod,
            deviceLabel: existingLabel,
            rotated: false,
          },
        };
      }
      const nextAccessToken = generateOpaqueToken();
      const nextAccessDigest = hashSecret(nextAccessToken);
      const nextAccessExpiresMs = nowMs + WEB_SESSION_ACCESS_TTL_MS;
      const keepPrevAccess = currentAccessExpiresMs > nowMs;
      return {
        rotated: false,
        reusedAccess: false,
        nextRefreshDigest: row.refresh_digest,
        prevRefreshDigest: row.prev_refresh_digest,
        prevGraceUntil: graceUntilMs,
        nextRefreshConfirmed: true,
        nextAccessDigest,
        prevAccessDigest: keepPrevAccess ? row.access_digest : null,
        prevAccessExpires: keepPrevAccess ? currentAccessExpiresMs : null,
        nextAccessExpiresMs,
        nextRefreshExpiresMs: currentRefreshExpiresMs,
        nextDeviceLabel: existingLabel,
        result: {
          sessionId: row.id,
          accessToken: nextAccessToken,
          accessExpiresAt: new Date(nextAccessExpiresMs).toISOString(),
          refreshExpiresAt: new Date(currentRefreshExpiresMs).toISOString(),
          authMethod,
          deviceLabel: existingLabel,
          rotated: false,
        },
      };
    }

    // Caller presented `prev_refresh_digest` inside the 30s grace window, proving its cookie jar
    // does not hold the current refresh token yet. Heal its cookie immediately when cached; if the
    // daemon restarted (cold cache) while unconfirmed, fall through to issue a fresh refresh token.
    if (hasWarmCachedRefresh && cachedGrace?.refreshToken) {
      const healCookieMaxAge = computeWebSessionCookieMaxAge(currentRefreshExpiresMs, nowMs);
      if (canReuseCachedAccess) {
        return {
          rotated: false,
          reusedAccess: true,
          nextRefreshDigest: row.refresh_digest,
          prevRefreshDigest: row.prev_refresh_digest,
          prevGraceUntil: graceUntilMs,
          nextRefreshConfirmed: isRefreshConfirmed,
          nextAccessDigest: row.access_digest,
          prevAccessDigest: row.prev_access_digest,
          prevAccessExpires:
            row.prev_access_expires === null ? null : Number(row.prev_access_expires),
          nextAccessExpiresMs: currentAccessExpiresMs,
          nextRefreshExpiresMs: currentRefreshExpiresMs,
          nextDeviceLabel: existingLabel,
          result: {
            sessionId: row.id,
            accessToken: cachedGrace.accessToken,
            accessExpiresAt: new Date(currentAccessExpiresMs).toISOString(),
            refreshToken: cachedGrace.refreshToken,
            refreshExpiresAt: new Date(currentRefreshExpiresMs).toISOString(),
            refreshMaxAgeSeconds: healCookieMaxAge,
            authMethod,
            deviceLabel: existingLabel,
            rotated: false,
          },
        };
      }
      const nextAccessToken = generateOpaqueToken();
      const nextAccessDigest = hashSecret(nextAccessToken);
      const nextAccessExpiresMs = nowMs + WEB_SESSION_ACCESS_TTL_MS;
      const keepPrevAccess = currentAccessExpiresMs > nowMs;
      return {
        rotated: false,
        reusedAccess: false,
        nextRefreshDigest: row.refresh_digest,
        prevRefreshDigest: row.prev_refresh_digest,
        prevGraceUntil: graceUntilMs,
        nextRefreshConfirmed: isRefreshConfirmed,
        nextAccessDigest,
        prevAccessDigest: keepPrevAccess ? row.access_digest : null,
        prevAccessExpires: keepPrevAccess ? currentAccessExpiresMs : null,
        nextAccessExpiresMs,
        nextRefreshExpiresMs: currentRefreshExpiresMs,
        nextDeviceLabel: existingLabel,
        result: {
          sessionId: row.id,
          accessToken: nextAccessToken,
          accessExpiresAt: new Date(nextAccessExpiresMs).toISOString(),
          refreshToken: cachedGrace.refreshToken,
          refreshExpiresAt: new Date(currentRefreshExpiresMs).toISOString(),
          refreshMaxAgeSeconds: healCookieMaxAge,
          authMethod,
          deviceLabel: existingLabel,
          rotated: false,
        },
      };
    }

    if (isRefreshConfirmed) {
      const nextAccessToken = generateOpaqueToken();
      const nextAccessDigest = hashSecret(nextAccessToken);
      const nextAccessExpiresMs = nowMs + WEB_SESSION_ACCESS_TTL_MS;
      const keepPrevAccess = currentAccessExpiresMs > nowMs;
      return {
        rotated: false,
        reusedAccess: false,
        nextRefreshDigest: row.refresh_digest,
        prevRefreshDigest: row.prev_refresh_digest,
        prevGraceUntil: graceUntilMs,
        nextRefreshConfirmed: true,
        nextAccessDigest,
        prevAccessDigest: keepPrevAccess ? row.access_digest : null,
        prevAccessExpires: keepPrevAccess ? currentAccessExpiresMs : null,
        nextAccessExpiresMs,
        nextRefreshExpiresMs: currentRefreshExpiresMs,
        nextDeviceLabel: existingLabel,
        result: {
          sessionId: row.id,
          accessToken: nextAccessToken,
          accessExpiresAt: new Date(nextAccessExpiresMs).toISOString(),
          refreshExpiresAt: new Date(currentRefreshExpiresMs).toISOString(),
          authMethod,
          deviceLabel: existingLabel,
          rotated: false,
        },
      };
    }
  }

  const nextRefreshExpiresMs = computeWebSessionRefreshExpiry(createdAtMs, nowMs);
  if (nextRefreshExpiresMs <= nowMs) return undefined;
  const nextRefreshToken = generateOpaqueToken();
  const nextRefreshDigest = hashSecret(nextRefreshToken);
  const prevGraceUntil = nowMs + WEB_SESSION_REFRESH_GRACE_MS;
  const nextAccessToken = generateOpaqueToken();
  const nextAccessDigest = hashSecret(nextAccessToken);
  const nextAccessExpiresMs = nowMs + WEB_SESSION_ACCESS_TTL_MS;
  const keepPrevAccess = currentAccessExpiresMs > nowMs;
  const prevAccessDigest = keepPrevAccess ? row.access_digest : null;
  const prevAccessExpires = keepPrevAccess ? currentAccessExpiresMs : null;
  const nextDeviceLabel = deviceLabel
    ? normalizeStoredDeviceLabel(deviceLabel)
    : row.device_label || 'Browser';
  // On unconfirmed-rotation recovery (caller still holds `prev_refresh_digest`), keep
  // `prev_refresh_digest` anchored to the presented token rather than the never-received digest.
  const nextPrevRefreshDigest = matchesCurrentRefresh
    ? row.refresh_digest
    : row.prev_refresh_digest;

  return {
    rotated: true,
    reusedAccess: false,
    nextRefreshDigest,
    prevRefreshDigest: nextPrevRefreshDigest,
    prevGraceUntil,
    nextRefreshConfirmed: false,
    nextAccessDigest,
    prevAccessDigest,
    prevAccessExpires,
    nextAccessExpiresMs,
    nextRefreshExpiresMs,
    nextDeviceLabel,
    result: {
      sessionId: row.id,
      accessToken: nextAccessToken,
      accessExpiresAt: new Date(nextAccessExpiresMs).toISOString(),
      refreshToken: nextRefreshToken,
      refreshExpiresAt: new Date(nextRefreshExpiresMs).toISOString(),
      refreshMaxAgeSeconds: computeWebSessionCookieMaxAge(nextRefreshExpiresMs, nowMs),
      authMethod,
      deviceLabel: nextDeviceLabel,
      rotated: true,
    },
  };
}
