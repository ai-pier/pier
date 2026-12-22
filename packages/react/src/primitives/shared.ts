import { useMemo } from 'react';
import { agentName, type Agent } from '@ai-pier/core';
import { PierClient, PierClientError } from '@ai-pier/sdk';

export type PierLocale = 'zh' | 'en';
export type PierTheme = 'light' | 'dark';

export interface PierConnectionProps<TClient> {
  /** Pre-configured PierClient (or compatible structural client; takes precedence over `hubOrigin` / `token`). */
  client?: TClient;
  /** Hub base URL (e.g. `https://hub.example.com` or `http://127.0.0.1:4477`). */
  hubOrigin?: string;
  /** Capability grant token, share token, or user Bearer token (omit when using SSO cookies). */
  token?: string;
  /** Optional custom fetch implementation (e.g. passing `{ credentials: 'include' }`). */
  fetch?: typeof fetch;
  /** Optional explicit theme override (`'light'` or `'dark'`); omits to inherit host `[data-theme]` / `[data-pier-theme]`. */
  theme?: PierTheme;
}

export function usePierClient<TClient>(
  givenClient: TClient | undefined,
  hubOrigin: string | undefined,
  token: string | undefined,
  customFetch: typeof fetch | undefined,
): TClient {
  return useMemo(
    () =>
      givenClient ??
      (new PierClient({
        baseUrl: hubOrigin ?? '',
        token,
        fetch: customFetch,
      }) as unknown as TClient),
    [givenClient, hubOrigin, token, customFetch],
  );
}

export type Uuid = `${string}-${string}-${string}-${string}-${string}`;

export function makeUuid(): Uuid {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  }) as Uuid;
}

export function authErrorStatus(cause: unknown): number | undefined {
  if (cause instanceof PierClientError) return cause.status;
  if (typeof cause === 'object' && cause !== null && 'status' in cause) {
    const status = (cause as { status?: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

export function isAbortError(cause: unknown): boolean {
  return cause instanceof Error && cause.name === 'AbortError';
}

export function isExpectedCapabilityStatus(cause: unknown): boolean {
  if (isAbortError(cause)) return true;
  const status = authErrorStatus(cause);
  return status === 403 || status === 404 || status === 409;
}

export function formatError(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.trim()) return cause.message;
  return fallback;
}

export function shortPath(path: string): string {
  const parts = path.split(/[/\\]/).filter(Boolean);
  return parts.length > 2 ? '…/' + parts.slice(-2).join('/') : path;
}

export function compactHomePath(path: string, home?: string): string {
  if (home && path.startsWith(home)) {
    const tail = path.slice(home.length);
    return tail ? '~' + tail : '~';
  }
  return path;
}

export function basenameOf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) || path;
}

export function formatRelativeTime(iso: string | undefined, locale: PierLocale): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 45) return locale === 'en' ? 'just now' : '刚刚';
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return locale === 'en' ? `${mins}m ago` : `${mins} 分钟前`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return locale === 'en' ? `${hrs}h ago` : `${hrs} 小时前`;
  const days = Math.round(hrs / 24);
  return locale === 'en' ? `${days}d ago` : `${days} 天前`;
}

export function formatDateTime(iso: string | null | undefined, locale: PierLocale): string {
  if (!iso) return locale === 'en' ? 'Never expires' : '永久有效';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return locale === 'en' ? 'Limited' : '限时有效';
  try {
    const dateFormat = new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    return dateFormat.format(dt);
  } catch {
    return iso;
  }
}

export function platformLabel(platform?: string): string | undefined {
  if (!platform) return undefined;
  if (platform.startsWith('darwin')) return 'macOS';
  if (platform.startsWith('linux')) return 'Linux';
  if (platform.startsWith('win32')) return 'Windows';
  return platform;
}

export function formatRuntimeLabel(agent: Agent, label?: string): string {
  return agentName(agent, label);
}

export function isLoopbackOrigin(value: string): boolean {
  try {
    const parsed = new URL(value.trim());
    const host = parsed.hostname.toLowerCase().replace(/^\[(.+)\]$/, '$1');
    if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
    const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    return Boolean(match && match.slice(1).every((part) => Number(part) <= 255));
  } catch {
    return false;
  }
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below.
  }
  try {
    if (typeof document !== 'undefined') {
      const el = document.createElement('textarea');
      el.value = text;
      el.setAttribute('readonly', '');
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(el);
      return ok;
    }
  } catch {
    // Ignore copy failure in restricted contexts.
  }
  return false;
}

export function generateRandomPassword(length = 12): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = new Uint8Array(length);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
