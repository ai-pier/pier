import { PierClientError, type TokenRefreshCallback } from '@ai-pier/sdk';
import {
  appBase,
  clearAccessToken,
  clearLegacyAuthKeys,
  readLegacyMigrationCredentials,
  setDraftAccountScope,
  storeToken,
  type LegacyMigrationCredentials,
} from './environment.ts';

const AUTH_CHANNEL_NAME = 'ai-pier.auth';

type AuthChannelMessage =
  | { readonly type: 'token'; readonly token: string }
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
      readonly code?: string;
      readonly message?: string;
    }
  | {
      readonly status: 'transient';
      readonly httpStatus?: number;
      readonly maintenance: boolean;
      readonly message: string;
    };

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

export function broadcastAuthToken(token: string): void {
  const channel = createAuthChannel();
  if (!channel) return;
  try {
    const message: AuthChannelMessage = { type: 'token', token };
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
      storeToken(data.token);
      clearLegacyAuthKeys();
      broadcastAuthToken(data.token);
      return {
        status: 'ok',
        token: data.token,
        expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : '',
        sessionId: typeof data.sessionId === 'string' ? data.sessionId : '',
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

  if (response.status === 401) {
    const data = (await response.json().catch(() => ({}))) as {
      error?: { code?: unknown; message?: unknown };
    };
    if (legacy.passwordSession || legacy.browserGrant) {
      clearLegacyAuthKeys({
        passwordSession: legacy.passwordSession,
        browserGrant: legacy.browserGrant,
      });
    }
    return {
      status: 'unauthorized',
      ...(typeof data.error?.code === 'string' && { code: data.error.code }),
      ...(typeof data.error?.message === 'string' && { message: data.error.message }),
    };
  }

  const maintenance = response.status === 503 || response.headers.get('x-pier-maintenance') === '1';
  const data = (await response.json().catch(() => ({}))) as {
    error?: { message?: unknown };
  };
  const message =
    typeof data.error?.message === 'string' && data.error.message
      ? data.error.message
      : maintenance
        ? '服务正在升级或重启，恢复后将自动进入工作区。'
        : '服务暂时不可用，恢复后将自动重试。';
  return { status: 'transient', httpStatus: response.status, maintenance, message };
}

/**
 * Single-flight session refresh backed by the HttpOnly `pier_refresh` cookie.
 * Shared across cold-start boot, `PierClient` HTTP 401 retry, and SSE `onTokenExpired`.
 * Never clears credentials on network errors or 503 maintenance responses.
 */
export function refreshWebSession(
  options: RefreshWebSessionOptions = {},
): Promise<WebSessionRefreshResult> {
  if (!inFlightRefresh) {
    inFlightRefresh = performWebSessionRefresh({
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
