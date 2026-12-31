import { PierClientError, type TokenRefreshCallback } from '@ai-pier/sdk';
import {
  appBase,
  clearAccessToken,
  clearLegacyAuthKeys,
  peekMemoryAccessToken,
  readLegacyMigrationCredentials,
  setDraftAccountScope,
  storeToken,
  type LegacyMigrationCredentials,
} from './environment.ts';

const AUTH_CHANNEL_NAME = 'ai-pier.auth';
const AUTH_REFRESH_LOCK_NAME = 'ai-pier.auth.refresh';
const CROSS_TAB_BROADCAST_GRACE_MS = 60;
const TRANSIENT_REFRESH_STATUSES = new Set([408, 429, 502, 503, 504]);

type AuthChannelMessage =
  | {
      readonly type: 'token';
      readonly token: string;
      readonly expiresAt?: string;
      readonly sessionId?: string;
    }
  | { readonly type: 'logout' };

export type WebSessionRefreshResult =
  | {
      readonly status: 'ok';
      readonly token: string;
      readonly expiresAt: string;
      readonly sessionId: string;
      readonly migrated: boolean;
    }
  | {
      readonly status: 'unauthorized';
      readonly httpStatus?: number;
      readonly code?: string;
      readonly message?: string;
    }
  | {
      readonly status: 'transient';
      readonly httpStatus?: number;
      readonly maintenance: boolean;
      readonly message: string;
    };

export interface RefreshFailureClassification {
  readonly kind: 'transient' | 'unauthorized';
  readonly maintenance: boolean;
}

/**
 * Classify a non-200 `/api/access/session/refresh` HTTP response.
 * Only transient outage/rate-limit/maintenance statuses stay in reconnect retry;
 * deterministic 4xx errors (400/401/403/404/405...) exit retry back to `AccessGate`.
 */
export function classifyRefreshFailure(
  status: number,
  headers?: Pick<Headers, 'get'>,
): RefreshFailureClassification {
  const maintenance = status === 503 || headers?.get('x-pier-maintenance') === '1';
  if (maintenance || TRANSIENT_REFRESH_STATUSES.has(status)) {
    return { kind: 'transient', maintenance };
  }
  return { kind: 'unauthorized', maintenance: false };
}

export interface RefreshWebSessionOptions {
  readonly allowLegacyMigration?: boolean;
  readonly bearerToken?: string;
  readonly signal?: AbortSignal;
}

/** Build a same-origin auth API URL respecting `<meta name="pier-base">`. */
export function authApiUrl(relativePath: string): string {
  const clean = relativePath.replace(/^\/+/, '');
  return appBase() + clean;
}

/** Base URL for `PierClient` derived from `<meta name="pier-base">` (empty string at root). */
export function authApiBaseUrl(): string {
  return appBase().replace(/\/+$/, '');
}

function createAuthChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  try {
    return new BroadcastChannel(AUTH_CHANNEL_NAME);
  } catch (error) {
    console.debug('[ai-pier] BroadcastChannel unavailable:', error);
    return null;
  }
}

export function broadcastAuthToken(
  token: string,
  meta?: { readonly expiresAt?: string; readonly sessionId?: string },
): void {
  const channel = createAuthChannel();
  if (!channel) return;
  try {
    const message: AuthChannelMessage = {
      type: 'token',
      token,
      ...(meta?.expiresAt ? { expiresAt: meta.expiresAt } : {}),
      ...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
    };
    channel.postMessage(message);
  } catch (error) {
    console.debug('[ai-pier] BroadcastChannel token post skipped:', error);
  } finally {
    channel.close();
  }
}

export function broadcastAuthLogout(): void {
  const channel = createAuthChannel();
  if (!channel) return;
  try {
    const message: AuthChannelMessage = { type: 'logout' };
    channel.postMessage(message);
  } catch (error) {
    console.debug('[ai-pier] BroadcastChannel logout post skipped:', error);
  } finally {
    channel.close();
  }
}

export function subscribeAuthChannel(handlers: {
  onToken(token: string): void;
  onLogout(): void;
}): () => void {
  const channel = createAuthChannel();
  if (!channel) return () => undefined;
  const onMessage = (event: MessageEvent<unknown>) => {
    const payload = event.data as Partial<AuthChannelMessage> | null;
    if (!payload || typeof payload !== 'object') return;
    if (payload.type === 'token' && typeof payload.token === 'string' && payload.token.trim()) {
      handlers.onToken(payload.token);
    } else if (payload.type === 'logout') {
      handlers.onLogout();
    }
  };
  channel.addEventListener('message', onMessage);
  return () => {
    channel.removeEventListener('message', onMessage);
    channel.close();
  };
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

let inFlightRefresh: Promise<WebSessionRefreshResult> | undefined;

interface WebLocksLike {
  request<T>(
    name: string,
    optionsOrCallback: { readonly ifAvailable?: boolean } | ((lock: unknown) => T | Promise<T>),
    callback?: (lock: unknown) => T | Promise<T>,
  ): Promise<T>;
}

function readWebLocks(): WebLocksLike | null {
  if (typeof navigator === 'undefined') return null;
  const candidate = (navigator as { locks?: unknown }).locks;
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    typeof (candidate as { request?: unknown }).request !== 'function'
  ) {
    return null;
  }
  return candidate as WebLocksLike;
}

async function performWebSessionRefresh(options: {
  readonly allowLegacyMigration: boolean;
  readonly bearerToken?: string;
}): Promise<WebSessionRefreshResult> {
  const legacy: LegacyMigrationCredentials = options.allowLegacyMigration
    ? readLegacyMigrationCredentials()
    : {};
  const body: Record<string, string> = {};
  if (legacy.passwordSession) body.legacyPasswordSession = legacy.passwordSession;
  if (legacy.browserGrant) body.legacyBrowserGrant = legacy.browserGrant;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (options.bearerToken) {
    headers.Authorization = 'Bearer ' + options.bearerToken;
  }

  let response: Response;
  try {
    response = await fetch(authApiUrl('api/access/session/refresh'), {
      method: 'POST',
      credentials: 'same-origin',
      mode: 'same-origin',
      referrerPolicy: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers,
      body: JSON.stringify(body),
    });
  } catch (error) {
    const message =
      error instanceof Error && error.message ? error.message : '网络连接中断，恢复后将自动重连。';
    return { status: 'transient', maintenance: false, message };
  }

  if (response.status === 200) {
    const data = (await response.json().catch(() => ({}))) as {
      token?: unknown;
      expiresAt?: unknown;
      sessionId?: unknown;
      migrated?: unknown;
    };
    if (typeof data.token === 'string' && data.token.trim()) {
      const expiresAt = typeof data.expiresAt === 'string' ? data.expiresAt : '';
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : '';
      storeToken(data.token);
      clearLegacyAuthKeys();
      broadcastAuthToken(data.token, { expiresAt, sessionId });
      return {
        status: 'ok',
        token: data.token,
        expiresAt,
        sessionId,
        migrated: data.migrated === true,
      };
    }
    return {
      status: 'transient',
      httpStatus: 502,
      maintenance: false,
      message: '工作区未返回有效的会话凭证，请稍后重试。',
    };
  }

  const classification = classifyRefreshFailure(response.status, response.headers);
  const data = (await response.json().catch(() => ({}))) as {
    error?: { code?: unknown; message?: unknown };
  };

  if (classification.kind === 'unauthorized') {
    // Only clear legacy localStorage credentials on explicit 401 rejection;
    // deterministic 403/400/404/405 errors must not destroy unvalidated local credentials.
    if (response.status === 401 && (legacy.passwordSession || legacy.browserGrant)) {
      clearLegacyAuthKeys({
        passwordSession: legacy.passwordSession,
        browserGrant: legacy.browserGrant,
      });
    }
    return {
      status: 'unauthorized',
      httpStatus: response.status,
      ...(typeof data.error?.code === 'string' && { code: data.error.code }),
      ...(typeof data.error?.message === 'string' && { message: data.error.message }),
    };
  }

  const message =
    typeof data.error?.message === 'string' && data.error.message
      ? data.error.message
      : classification.maintenance
        ? '服务正在升级或重启，恢复后将自动进入工作区。'
        : '服务暂时不可用，恢复后将自动重试。';
  return {
    status: 'transient',
    httpStatus: response.status,
    maintenance: classification.maintenance,
    message,
  };
}

async function runCoordinatedWebSessionRefresh(options: {
  readonly allowLegacyMigration: boolean;
  readonly bearerToken?: string;
}): Promise<WebSessionRefreshResult> {
  const locks = readWebLocks();
  if (!locks) {
    return performWebSessionRefresh(options);
  }

  const tokenBefore = peekMemoryAccessToken();
  const channel = createAuthChannel();
  let crossTabResult: WebSessionRefreshResult | undefined;
  let wakeChannelWaiter: (() => void) | undefined;

  const onChannelMessage = (event: MessageEvent<unknown>) => {
    const payload = event.data as Partial<AuthChannelMessage> | null;
    if (!payload || typeof payload !== 'object') return;
    if (
      payload.type === 'token' &&
      typeof payload.token === 'string' &&
      payload.token.trim() &&
      payload.token !== tokenBefore
    ) {
      storeToken(payload.token);
      crossTabResult = {
        status: 'ok',
        token: payload.token,
        expiresAt: typeof payload.expiresAt === 'string' ? payload.expiresAt : '',
        sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : '',
        migrated: false,
      };
      wakeChannelWaiter?.();
    } else if (payload.type === 'logout') {
      clearAccessToken();
      crossTabResult = { status: 'unauthorized', code: 'logged_out' };
      wakeChannelWaiter?.();
    }
  };
  channel?.addEventListener('message', onChannelMessage);

  try {
    let acquiredImmediately = false;
    const immediate = await locks.request<WebSessionRefreshResult | undefined>(
      AUTH_REFRESH_LOCK_NAME,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) return undefined;
        acquiredImmediately = true;
        if (crossTabResult) return crossTabResult;
        return performWebSessionRefresh(options);
      },
    );
    if (acquiredImmediately && immediate) {
      return immediate;
    }

    return await locks.request<WebSessionRefreshResult>(AUTH_REFRESH_LOCK_NAME, async () => {
      if (crossTabResult) return crossTabResult;
      const updatedToken = peekMemoryAccessToken();
      if (updatedToken && updatedToken !== tokenBefore) {
        return {
          status: 'ok',
          token: updatedToken,
          expiresAt: '',
          sessionId: '',
          migrated: false,
        };
      }
      if (channel) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            wakeChannelWaiter = undefined;
            resolve();
          }, CROSS_TAB_BROADCAST_GRACE_MS);
          wakeChannelWaiter = () => {
            clearTimeout(timer);
            wakeChannelWaiter = undefined;
            resolve();
          };
          if (crossTabResult) wakeChannelWaiter();
        });
        if (crossTabResult) return crossTabResult;
        const afterGraceToken = peekMemoryAccessToken();
        if (afterGraceToken && afterGraceToken !== tokenBefore) {
          return {
            status: 'ok',
            token: afterGraceToken,
            expiresAt: '',
            sessionId: '',
            migrated: false,
          };
        }
      }
      return performWebSessionRefresh(options);
    });
  } finally {
    channel?.removeEventListener('message', onChannelMessage);
    channel?.close();
  }
}

/**
 * Single-flight session refresh backed by the HttpOnly `pier_refresh` cookie,
 * coordinated across browser tabs with `navigator.locks` + `BroadcastChannel`.
 * Shared across cold-start boot, `PierClient` HTTP 401 retry, and SSE `onTokenExpired`.
 * Never clears credentials on network errors, 503 maintenance, or deterministic non-401 4xx.
 */
export function refreshWebSession(
  options: RefreshWebSessionOptions = {},
): Promise<WebSessionRefreshResult> {
  if (!inFlightRefresh) {
    inFlightRefresh = runCoordinatedWebSessionRefresh({
      allowLegacyMigration: options.allowLegacyMigration === true,
      bearerToken: options.bearerToken,
    }).finally(() => {
      inFlightRefresh = undefined;
    });
  }
  return awaitWithSignal(inFlightRefresh, options.signal);
}

/**
 * Build the `onTokenExpired` hook shared by `PierClient` HTTP transport and SSE stream.
 * - Returns a fresh Access Token on 200.
 * - Returns `undefined` ONLY on explicit 401 (invoking `onUnauthorized` so UI can exit cleanly).
 * - Throws a transient 503 `PierClientError` on network/503 outage so callers never misclassify
 *   maintenance as a revoked login.
 */
export function createTokenRefreshHandler(onUnauthorized?: () => void): TokenRefreshCallback {
  return async () => {
    const result = await refreshWebSession({ allowLegacyMigration: false });
    if (result.status === 'ok') return result.token;
    if (result.status === 'unauthorized') {
      onUnauthorized?.();
      return undefined;
    }
    throw new PierClientError(
      result.maintenance ? 'server_shutting_down' : 'service_unavailable',
      result.message,
      result.httpStatus ?? 503,
    );
  };
}

/** Revoke the current `web_session`, clear the HttpOnly refresh cookie, and purge in-memory state. */
export async function logoutWebSession(currentToken?: string): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (currentToken) headers.Authorization = 'Bearer ' + currentToken;
  try {
    await fetch(authApiUrl('api/access/session/logout'), {
      method: 'POST',
      credentials: 'same-origin',
      mode: 'same-origin',
      referrerPolicy: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers,
      body: JSON.stringify({}),
    });
  } catch (error) {
    console.debug('[ai-pier] session logout network notice:', error);
  } finally {
    clearAccessToken();
    clearLegacyAuthKeys();
    setDraftAccountScope('');
    broadcastAuthLogout();
  }
}

export function resetAuthSessionForTests(): void {
  inFlightRefresh = undefined;
}
