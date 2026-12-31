import { PierClientError } from '@ai-pier/sdk';
import { commitNavigation } from './mobile/useMobileNavStack.ts';
import {
  formatDraftAccountScope,
  isEphemeralDraftAccountScope,
  setDraftAccountScope as setPersistedDraftAccountScope,
  type DraftAccountIdentity,
} from './draft-persistence.ts';
import { isPairConfirmHash } from './pair-url.ts';
export {
  DRAFT_PREFIX,
  defaultDraftStore,
  flushPendingDrafts,
  formatDraftAccountScope,
  getDraftAccountScope,
  getDraftStorageNamespace,
  hasUnsavedEphemeralDrafts,
  invalidateCleanDraftCache,
  invalidateDraftCache,
  isEphemeralDraftAccountScope,
  isUnverifiedAccountScope,
  loadDraft,
  loadDraftSnapshot,
  resolveAuthenticatedDraftScope,
  saveDraft,
  selectActiveWorkspaceScope,
  sentDraftId,
  sentDrafts,
  type Draft,
  type DraftAccountIdentity,
  type FailedSendRecord,
  type ResolveDraftScopeInput,
  type SaveDraftOptions,
  type WorkspaceScopeTransition,
} from './draft-persistence.ts';

const TOKEN_KEY = 'ai-pier.token';
const EPHEMERAL_TAB_SCOPE_KEY = 'ai-pier.ephemeral-scope';
const LOCAL_BROWSER_GRANT_KEY = 'ai-pier.local-browser-grant';
const PASSWORD_SESSION_KEY = 'ai-pier.password-session';
const SHARE_TOKEN_PREFIX = 'ai-pier.share-token.';
const OPAQUE_TOKEN_43 = /^[A-Za-z0-9_-]{43}$/;

function takeFragmentParameter(name: string, navigationMarker?: string) {
  if (typeof location === 'undefined') return;
  const url = new URL(location.href);
  if (isPairConfirmHash(url.hash)) return;
  const params = new URLSearchParams(url.hash.slice(1));
  const value = params.get(name);
  if (value === null) return;
  params.delete(name);
  if (navigationMarker) url.searchParams.delete(navigationMarker);
  url.hash = params.toString();
  history.replaceState(null, '', url);
  return value;
}

let memoryAccessToken: string | undefined;
let lastTokenFromFragment = false;
let lastTokenFromLegacySessionStorage = false;

function safeBrowserStorage(kind: 'session' | 'local'): Storage | null {
  try {
    const store = kind === 'session' ? sessionStorage : localStorage;
    return store ?? null;
  } catch (error) {
    console.debug(`[ai-pier] ${kind}Storage unavailable:`, error);
    return null;
  }
}

function safeStorageGet(kind: 'session' | 'local', key: string): string | null {
  const store = safeBrowserStorage(kind);
  if (!store) return null;
  try {
    return store.getItem(key);
  } catch (error) {
    console.debug(`[ai-pier] ${kind}Storage read failed:`, error);
    return null;
  }
}

function safeStorageSet(kind: 'session' | 'local', key: string, value: string): void {
  const store = safeBrowserStorage(kind);
  if (!store) return;
  try {
    store.setItem(key, value);
  } catch (error) {
    console.debug(`[ai-pier] ${kind}Storage write failed:`, error);
  }
}

function safeStorageRemove(kind: 'session' | 'local', key: string): void {
  const store = safeBrowserStorage(kind);
  if (!store) return;
  try {
    store.removeItem(key);
  } catch (error) {
    console.debug(`[ai-pier] ${kind}Storage remove failed:`, error);
  }
}

function clearEphemeralTabMarkers(store: Storage | null = safeBrowserStorage('session')): void {
  if (!store) return;
  try {
    const ephemeralKeys: string[] = [];
    for (let index = 0; index < store.length; index++) {
      const key = store.key(index);
      if (key && (key.startsWith('ai-pier.card.') || key.startsWith('ai-pier.question.'))) {
        ephemeralKeys.push(key);
      }
    }
    for (const key of ephemeralKeys) store.removeItem(key);
  } catch (error) {
    console.debug('[ai-pier] sessionStorage ephemeral cleanup skipped:', error);
  }
}

/**
 * Update the active account scope for draft storage and clear per-tab
 * card/question markers whenever this tab switches to a different verified
 * workspace or account.
 */
export function setDraftAccountScope(scopeOrIdentity?: string | DraftAccountIdentity | null): void {
  const next =
    typeof scopeOrIdentity === 'string'
      ? scopeOrIdentity.trim()
      : formatDraftAccountScope(scopeOrIdentity);
  if (next && !isEphemeralDraftAccountScope(next)) {
    const prevScope = safeStorageGet('session', EPHEMERAL_TAB_SCOPE_KEY);
    if (prevScope && prevScope !== next) {
      clearEphemeralTabMarkers();
    }
    safeStorageSet('session', EPHEMERAL_TAB_SCOPE_KEY, next);
  }
  setPersistedDraftAccountScope(scopeOrIdentity);
}

/**
 * Keep Access Tokens strictly in process memory (never persisting plaintext
 * credentials to `sessionStorage` or `localStorage`), while preserving draft
 * storage and per-tab card/question markers across cookie-backed reloads and
 * routine access-token refreshes for the same authenticated workspace/account.
 */
export function storeToken(token: string) {
  const previous = memoryAccessToken;
  const legacySessionToken = safeStorageGet('session', TOKEN_KEY);
  const legacyChanged = legacySessionToken !== null && legacySessionToken !== token;
  const changed = previous !== token && legacySessionToken !== token;
  memoryAccessToken = token;
  if (changed) {
    lastTokenFromLegacySessionStorage = false;
  }
  const store = safeBrowserStorage('session');
  if (!store) return;
  try {
    if (legacySessionToken !== null) {
      store.removeItem(TOKEN_KEY);
    }
    if (legacyChanged) {
      clearEphemeralTabMarkers(store);
    }
  } catch (error) {
    console.debug('[ai-pier] sessionStorage token cleanup skipped:', error);
  }
}

export function clearAccessToken(expectedToken?: string) {
  if (expectedToken !== undefined && memoryAccessToken !== expectedToken) return;
  memoryAccessToken = undefined;
  lastTokenFromFragment = false;
  lastTokenFromLegacySessionStorage = false;
  safeStorageRemove('session', TOKEN_KEY);
  safeStorageRemove('session', EPHEMERAL_TAB_SCOPE_KEY);
  clearEphemeralTabMarkers();
  setDraftAccountScope('');
}

export function peekMemoryAccessToken(): string | undefined {
  return memoryAccessToken;
}

export function consumeTokenFromFragmentFlag(): boolean {
  const value = lastTokenFromFragment;
  lastTokenFromFragment = false;
  return value;
}

export function consumeLegacySessionTokenFlag(): boolean {
  const value = lastTokenFromLegacySessionStorage;
  lastTokenFromLegacySessionStorage = false;
  return value;
}

export function takeTokenFromHash(): string | undefined {
  const supplied = takeFragmentParameter('token');
  if (supplied === undefined) return undefined;
  lastTokenFromFragment = true;
  lastTokenFromLegacySessionStorage = false;
  storeToken(supplied);
  return memoryAccessToken;
}

export function readToken(): string | undefined {
  const supplied = takeTokenFromHash();
  if (supplied !== undefined) return supplied;
  if (memoryAccessToken) return memoryAccessToken;
  const seeded = safeStorageGet('session', TOKEN_KEY);
  if (seeded) {
    // Lift any legacy sessionStorage token into memory, mark for one-time cookie upgrade, and clear plaintext storage.
    memoryAccessToken = seeded;
    lastTokenFromLegacySessionStorage = true;
    safeStorageRemove('session', TOKEN_KEY);
    return memoryAccessToken;
  }
  return undefined;
}

export interface LegacyMigrationCredentials {
  readonly passwordSession?: string;
  readonly browserGrant?: string;
}

export function readLegacyMigrationCredentials(): LegacyMigrationCredentials {
  const rawPasswordSession = safeStorageGet('local', PASSWORD_SESSION_KEY);
  const passwordSession =
    rawPasswordSession && OPAQUE_TOKEN_43.test(rawPasswordSession) ? rawPasswordSession : undefined;
  const isLocalHttp =
    typeof location !== 'undefined' &&
    location.hostname === '127.0.0.1' &&
    location.protocol === 'http:';
  const rawBrowserGrant = isLocalHttp ? safeStorageGet('local', LOCAL_BROWSER_GRANT_KEY) : null;
  const browserGrant =
    rawBrowserGrant && OPAQUE_TOKEN_43.test(rawBrowserGrant) ? rawBrowserGrant : undefined;
  return {
    ...(passwordSession && { passwordSession }),
    ...(browserGrant && { browserGrant }),
  };
}

export function clearLegacyAuthKeys(match?: LegacyMigrationCredentials) {
  if (!match) {
    safeStorageRemove('local', PASSWORD_SESSION_KEY);
    safeStorageRemove('local', LOCAL_BROWSER_GRANT_KEY);
    safeStorageRemove('session', TOKEN_KEY);
    return;
  }
  if (
    match.passwordSession &&
    safeStorageGet('local', PASSWORD_SESSION_KEY) === match.passwordSession
  ) {
    safeStorageRemove('local', PASSWORD_SESSION_KEY);
  }
  if (
    match.browserGrant &&
    safeStorageGet('local', LOCAL_BROWSER_GRANT_KEY) === match.browserGrant
  ) {
    safeStorageRemove('local', LOCAL_BROWSER_GRANT_KEY);
  }
}

export function rememberPasswordSession(token: string) {
  storeToken(token);
  safeStorageRemove('local', PASSWORD_SESSION_KEY);
}
export function forgetPasswordSession(token: string) {
  if (memoryAccessToken === token) {
    memoryAccessToken = undefined;
    lastTokenFromFragment = false;
    lastTokenFromLegacySessionStorage = false;
  }
  if (safeStorageGet('local', PASSWORD_SESSION_KEY) === token)
    safeStorageRemove('local', PASSWORD_SESSION_KEY);
  if (safeStorageGet('session', TOKEN_KEY) === token) safeStorageRemove('session', TOKEN_KEY);
  if (!memoryAccessToken) {
    safeStorageRemove('session', EPHEMERAL_TAB_SCOPE_KEY);
    clearEphemeralTabMarkers();
    setDraftAccountScope('');
  }
}
export function securePasswordPage() {
  return (
    location.protocol === 'https:' ||
    (location.protocol === 'http:' && location.hostname === '127.0.0.1')
  );
}

export function takeAccessLink() {
  return takeFragmentParameter('invite', 'open');
}

export function localBrowserGrant() {
  return safeStorageGet('local', LOCAL_BROWSER_GRANT_KEY);
}

export function rememberLocalBrowserGrant(_grant: unknown) {
  // Persistence is now owned by the HttpOnly pier_refresh cookie; remove any legacy plaintext key.
  safeStorageRemove('local', LOCAL_BROWSER_GRANT_KEY);
}

export function forgetLocalBrowserGrant(grant: string) {
  if (localBrowserGrant() === grant) safeStorageRemove('local', LOCAL_BROWSER_GRANT_KEY);
}

export async function redeemAccessLink(invite: string, signal: AbortSignal) {
  const response = await fetch(appBase() + 'api/access/redeem', {
    method: 'POST',
    credentials: 'same-origin',
    mode: 'same-origin',
    referrerPolicy: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ invite }),
    redirect: 'error',
    cache: 'no-store',
    signal,
  });
  if (response.status === 410) throw new Error('这个授权链接已使用或已过期，请打开新的授权链接。');
  if (!response.ok) throw new Error('无法使用此授权链接，请打开新的授权链接。');
  const result = (await response.json()) as { token?: string };
  if (!result.token) throw new Error('工作区未返回有效的访问凭证。');
  if (!signal.aborted) clearLegacyAuthKeys();
  return result.token;
}

export function sessionInUrl(): string {
  return new URLSearchParams(location.hash.slice(1)).get('session') || '';
}
export function appBase(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="pier-base"]')?.content;
  if (!meta) return '/';
  const normalized = meta.startsWith('/') ? meta : '/' + meta;
  return normalized.endsWith('/') ? normalized : normalized + '/';
}
export function isStandaloneShowcase(): boolean {
  return document.querySelector<HTMLMetaElement>('meta[name="pier-mode"]')?.content === 'showcase';
}
export function shareInUrl(): string {
  return new URLSearchParams(location.hash.slice(1)).get('share') || '';
}
/** Validate that a Hub origin uses strictly http: or https: without credentials or control chars. */
export function parseSafeHubOrigin(raw: string | undefined): string | undefined {
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password
    ) {
      return undefined;
    }
    return trimmed;
  } catch {
    return undefined;
  }
}
export interface StoredShareAccess {
  token: string;
  sessionId: string;
  mode: 'read-only' | 'reply';
  expiresAt: string | null;
}
export function readShareSession(shareId: string): StoredShareAccess | undefined {
  const raw = safeStorageGet('session', SHARE_TOKEN_PREFIX + shareId);
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.token === 'string' &&
      typeof parsed?.sessionId === 'string' &&
      (parsed?.mode === 'read-only' || parsed?.mode === 'reply')
    ) {
      return {
        token: parsed.token,
        sessionId: parsed.sessionId,
        mode: parsed.mode,
        expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : null,
      };
    }
  } catch {
    safeStorageRemove('session', SHARE_TOKEN_PREFIX + shareId);
  }
}
export function storeShareSession(shareId: string, grant: StoredShareAccess) {
  safeStorageSet('session', SHARE_TOKEN_PREFIX + shareId, JSON.stringify(grant));
}
export function clearShareSession(shareId: string) {
  safeStorageRemove('session', SHARE_TOKEN_PREFIX + shareId);
}
export interface NavigateOptions {
  /** Mobile only: open the new-session layer instead of the list root. */
  compose?: boolean;
  more?: boolean;
  replace?: boolean;
}
/** The URL hash is the single fact source for the selected session and mobile layer. */
export function navigate(id: string, options: NavigateOptions = {}) {
  const next = new URLSearchParams();
  if (id) next.set('session', id);
  else if (options.compose) next.set('compose', '1');
  else if (options.more) next.set('more', '1');
  commitNavigation(next.toString(), options.replace === true);
}
export function onNavigate(callback: () => void): () => void {
  window.addEventListener('hashchange', callback);
  return () => window.removeEventListener('hashchange', callback);
}

export { agentName } from '@ai-pier/core';

const NETWORK_ERROR_PATTERN =
  /failed to fetch|load failed|networkerror|err_network|network connection (was lost|interrupted)|the network connection was lost/i;

/**
 * True only for transport-level connectivity failures (browser offline, DNS/TCP
 * failure, blocked request). HTTP error responses are PierClientError and must
 * keep their server-provided message, so they are never classified here.
 */
export function isNetworkError(error: unknown): boolean {
  if (error instanceof PierClientError) return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown };
  if (typeof candidate.code === 'string' && candidate.code === 'ERR_NETWORK') return true;
  const name = typeof candidate.name === 'string' ? candidate.name : '';
  if (name === 'NetworkError') return true;
  const message = error instanceof Error ? error.message : candidate.message;
  return typeof message === 'string' && NETWORK_ERROR_PATTERN.test(message);
}

export function networkUnavailableMessage(locale: 'zh' | 'en' = 'zh') {
  return locale === 'en'
    ? 'Network unavailable. Check your connection and retry.'
    : '网络连接中断，请检查网络后重试';
}

/**
 * The global connection banner owns connectivity communication. A transport
 * error box is redundant when the global link is down and a cached view is on
 * screen; first-open failures without cache still need the friendly card.
 */
export function isStaleNetworkFailure(
  disconnected: boolean,
  hasCachedContent: boolean,
  error: unknown,
): boolean {
  return disconnected && hasCachedContent && isNetworkError(error);
}

export function problem(error: unknown, locale: 'zh' | 'en' = 'zh') {
  if (isNetworkError(error)) return networkUnavailableMessage(locale);
  if (error instanceof PierClientError) {
    if (error.status === 401)
      return '访问凭证已失效。请在运行服务的机器上执行 pnpm open，用新链接重新打开。';
    return error.requestId ? error.message + '（请求 ' + error.requestId + '）' : error.message;
  }
  return error instanceof Error ? error.message : '请求未完成。';
}

export function isDeviceOffline(error: unknown) {
  return error instanceof PierClientError && error.code === 'device_offline';
}
