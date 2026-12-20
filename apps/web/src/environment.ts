import type { TurnDelivery } from '@ai-pier/core';
import { discardImages, type DraftImage } from './draft-images.ts';
import { PierClientError, type ReplySettings, type SessionMention } from '@ai-pier/sdk';
import { commitNavigation } from './mobile/useMobileNavStack.ts';

const TOKEN_KEY = 'ai-pier.token';
const LOCAL_BROWSER_GRANT_KEY = 'ai-pier.local-browser-grant';
const PASSWORD_SESSION_KEY = 'ai-pier.password-session';
const SHARE_TOKEN_PREFIX = 'ai-pier.share-token.';
const DRAFT_PREFIX = 'ai-pier.draft.';

function takeFragmentParameter(name: string, navigationMarker?: string) {
  const url = new URL(location.href);
  const params = new URLSearchParams(url.hash.slice(1));
  const value = params.get(name);
  if (value === null) return;
  params.delete(name);
  if (navigationMarker) url.searchParams.delete(navigationMarker);
  url.hash = params.toString();
  history.replaceState(null, '', url);
  return value;
}

export function storeToken(token: string) {
  if (sessionStorage.getItem(TOKEN_KEY) === token) return;
  for (const key of Object.keys(sessionStorage)) {
    if (key.startsWith(DRAFT_PREFIX)) {
      const images = loadDraft(key.slice(DRAFT_PREFIX.length)).images;
      if (images?.length) void discardImages(images);
      sessionStorage.removeItem(key);
    } else if (key.startsWith('ai-pier.card.') || key.startsWith('ai-pier.question.'))
      sessionStorage.removeItem(key);
  }
  sessionStorage.setItem(TOKEN_KEY, token);
}

export function readToken(): string | undefined {
  const supplied = takeFragmentParameter('token');
  if (supplied !== undefined) storeToken(supplied);
  return (
    sessionStorage.getItem(TOKEN_KEY) || localStorage.getItem(PASSWORD_SESSION_KEY) || undefined
  );
}

export function rememberPasswordSession(token: string) {
  localStorage.setItem(PASSWORD_SESSION_KEY, token);
}
export function forgetPasswordSession(token: string) {
  if (localStorage.getItem(PASSWORD_SESSION_KEY) === token)
    localStorage.removeItem(PASSWORD_SESSION_KEY);
  if (sessionStorage.getItem(TOKEN_KEY) === token) sessionStorage.removeItem(TOKEN_KEY);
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
  return localStorage.getItem(LOCAL_BROWSER_GRANT_KEY);
}

export function rememberLocalBrowserGrant(grant: unknown) {
  if (typeof grant === 'string') localStorage.setItem(LOCAL_BROWSER_GRANT_KEY, grant);
}

export function forgetLocalBrowserGrant(grant: string) {
  if (localBrowserGrant() === grant) localStorage.removeItem(LOCAL_BROWSER_GRANT_KEY);
}

export async function redeemAccessLink(invite: string, signal: AbortSignal) {
  const response = await fetch('/api/access/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ invite }),
    redirect: 'error',
    cache: 'no-store',
    signal,
  });
  if (response.status === 410) throw new Error('这个授权链接已使用或已过期，请打开新的授权链接。');
  if (!response.ok) throw new Error('无法使用此授权链接，请打开新的授权链接。');
  const result = (await response.json()) as { token?: string; grant?: string };
  if (!result.token) throw new Error('工作区未返回有效的访问凭证。');
  if (!signal.aborted) rememberLocalBrowserGrant(result.grant);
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
/** Validate that a Hub origin uses strictly http: or https: before navigating. */
export function parseSafeHubOrigin(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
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
  const raw = sessionStorage.getItem(SHARE_TOKEN_PREFIX + shareId);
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
    sessionStorage.removeItem(SHARE_TOKEN_PREFIX + shareId);
  }
}
export function storeShareSession(shareId: string, grant: StoredShareAccess) {
  sessionStorage.setItem(SHARE_TOKEN_PREFIX + shareId, JSON.stringify(grant));
}
export function clearShareSession(shareId: string) {
  sessionStorage.removeItem(SHARE_TOKEN_PREFIX + shareId);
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

/** Accepted copies share the draft lifetime, including credential rotation. */
export function sentDrafts(id: string) {
  const prefix = 'sent:' + encodeURIComponent(id) + ':';
  return Object.keys(sessionStorage)
    .filter((key) => key.startsWith(DRAFT_PREFIX + prefix))
    .map((key) => key.slice(DRAFT_PREFIX.length));
}
export function sentDraftId(id: string, requestId: string) {
  return 'sent:' + encodeURIComponent(id) + ':' + encodeURIComponent(requestId);
}
export interface Draft {
  receiptClientId?: string;
  submittedAt?: number;
  images?: DraftImage[];
  mentions?: SessionMention[];
  text: string;
  requestId?: string;
  requestSettings?: ReplySettings | null;
  requestDelivery?: TurnDelivery;
  settings?: ReplySettings;
}
function draftMentions(input: unknown): SessionMention[] | undefined {
  if (!Array.isArray(input)) return;
  const list = input.filter(
    (item): item is SessionMention =>
      !!item && typeof item === 'object' && typeof (item as SessionMention).sessionId === 'string',
  );
  return list.length ? list : undefined;
}
function draftSettings(input: unknown): ReplySettings | undefined {
  if (!input || typeof input !== 'object') return;
  const { model, effort, permissionMode, provider } = input as Record<string, unknown>;
  const settings = {
    ...(typeof model === 'string' && model.trim() && { model }),
    ...(typeof effort === 'string' && effort.trim() && { effort }),
    ...(typeof permissionMode === 'string' && permissionMode.trim() && { permissionMode }),
    ...(typeof provider === 'string' && provider.trim() && { provider }),
  };
  return settings.model || settings.effort || settings.permissionMode || settings.provider
    ? settings
    : undefined;
}
export function loadDraft(id: string): Draft {
  const raw = sessionStorage.getItem(DRAFT_PREFIX + id);
  if (raw) {
    try {
      const v = JSON.parse(raw);
      if (typeof v.text === 'string')
        return {
          text: v.text,
          receiptClientId: typeof v.receiptClientId === 'string' ? v.receiptClientId : undefined,
          submittedAt:
            typeof v.submittedAt === 'number' && Number.isFinite(new Date(v.submittedAt).getTime())
              ? v.submittedAt
              : undefined,
          images: Array.isArray(v.images)
            ? v.images.filter(
                (i: DraftImage) =>
                  i &&
                  typeof i.key === 'string' &&
                  typeof i.name === 'string' &&
                  typeof i.size === 'number',
              )
            : undefined,
          mentions: draftMentions(v.mentions),
          requestId: typeof v.requestId === 'string' ? v.requestId : undefined,
          requestDelivery:
            v.requestId &&
            (v.requestDelivery?.mode === 'queue' || v.requestDelivery?.mode === 'steer') &&
            typeof v.requestDelivery.turnId === 'string'
              ? v.requestDelivery
              : undefined,
          requestSettings: v.requestSettings === null ? null : draftSettings(v.requestSettings),
          settings: draftSettings(v.settings),
        };
    } catch {
      /* A draft is local to this tab and can be discarded if corrupt. */
    }
  }
  return { text: '' };
}
export function saveDraft(id: string, draft: Draft) {
  if (draft.text || draft.images?.length || draft.mentions?.length || draft.settings)
    sessionStorage.setItem(DRAFT_PREFIX + id, JSON.stringify(draft));
  else sessionStorage.removeItem(DRAFT_PREFIX + id);
}
