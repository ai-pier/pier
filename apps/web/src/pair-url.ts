import { uplinkAccessLevels, type UplinkAccessLevel } from '@ai-pier/core';

export interface ParsedPairConfirmRequest {
  origin?: string;
  originError?: string;
  code?: string;
  token?: string;
  invitation?: string;
  pin?: string;
  name?: string;
  consoleUrl?: string;
  keepLocalHub: boolean;
  access: UplinkAccessLevel;
  allowedWorkspaces: string[];
  excludedWorkspaces: string[];
  allowedSessionIds: string[];
  disallowedTools: string[];
  allowAutoUpdate: boolean;
  allowPlugins: boolean;
  returnUrl?: string;
  rejectedReturnUrl?: boolean;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0:0:0:0:0:0:0:1']);

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[(.+)\]$/, '$1');
  if (LOOPBACK_HOSTS.has(normalized)) return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  return Boolean(match && match.slice(1).every((part) => Number(part) <= 255));
}

/** Validate a Hub API origin: `https:` anywhere, or `http:` strictly on loopback. */
export function parseSafePairOrigin(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  const allowedProtocol =
    parsed.protocol === 'https:' ||
    (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
  if (!allowedProtocol || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return undefined;
  }
  const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/$/, '');
  return `${parsed.origin}${cleanPath}`;
}

/** Validate a returnUrl: strictly `https:` or loopback `http:`, never `javascript:`/`data:`. */
export function parseSafeReturnUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  const allowedProtocol =
    parsed.protocol === 'https:' ||
    (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
  if (!allowedProtocol || parsed.username || parsed.password) {
    return undefined;
  }
  return parsed.href;
}

/** Validate an optional console URL (`http:` or `https:` without credentials). */
export function parseSafeConsoleUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username ||
    parsed.password
  ) {
    return undefined;
  }
  return parsed.href;
}

export function isPairConfirmHash(hash: string): boolean {
  return hash === '#/pair' || hash.startsWith('#/pair#') || hash.startsWith('#/pair?');
}

function extractPairHashQuery(hash: string): string {
  if (hash.startsWith('#/pair#')) return hash.slice('#/pair#'.length);
  if (hash.startsWith('#/pair?')) return hash.slice('#/pair?'.length);
  return '';
}

function parseBoolParam(raw: string | null, fallback: boolean): boolean {
  if (raw === null) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') return true;
  if (normalized === '0' || normalized === 'false' || normalized === 'no') return false;
  return fallback;
}

/**
 * Parse `#/pair` parameters strictly from `window.location.hash` (never from `location.search`)
 * and immediately strip sensitive fragments from the browser URL via `history.replaceState`.
 */
export function consumePairConfirmFromHash(): ParsedPairConfirmRequest | null {
  if (typeof location === 'undefined') return null;
  if (!isPairConfirmHash(location.hash)) return null;
  const query = extractPairHashQuery(location.hash);
  const params = new URLSearchParams(query);

  // Immediately wipe sensitive parameters (token/code/invitation/pin) from the URL fragment.
  if (query.length > 0) {
    try {
      const cleanUrl = new URL(location.href);
      cleanUrl.hash = '#/pair';
      history.replaceState(history.state, '', cleanUrl);
    } catch {
      /* ignore restricted history environments */
    }
  }

  const rawOrigin = params.get('origin') ?? params.get('hub') ?? undefined;
  const safeOrigin = parseSafePairOrigin(rawOrigin);
  const rawReturnUrl = params.get('returnUrl') ?? params.get('return_url') ?? undefined;
  const safeReturnUrl = parseSafeReturnUrl(rawReturnUrl);
  const rawAccess = params.get('access')?.trim() ?? '';
  const access: UplinkAccessLevel = (uplinkAccessLevels as readonly string[]).includes(rawAccess)
    ? (rawAccess as UplinkAccessLevel)
    : 'read_only_fork';
  const rawConsoleUrl = params.get('consoleUrl') ?? params.get('console_url') ?? undefined;

  return {
    ...(safeOrigin && { origin: safeOrigin }),
    ...(rawOrigin &&
      !safeOrigin && { originError: '目标地址协议无效，仅支持 HTTPS 或本机回环 HTTP。' }),
    ...(params.get('code')?.trim() && { code: params.get('code')!.trim() }),
    ...(params.get('token')?.trim() && { token: params.get('token')!.trim() }),
    ...(params.get('invitation')?.trim() && { invitation: params.get('invitation')!.trim() }),
    ...(params.get('pin')?.trim() && { pin: params.get('pin')!.trim() }),
    ...(params.get('name')?.trim() && { name: params.get('name')!.trim().slice(0, 128) }),
    ...(parseSafeConsoleUrl(rawConsoleUrl) && { consoleUrl: parseSafeConsoleUrl(rawConsoleUrl) }),
    keepLocalHub: parseBoolParam(params.get('keepLocalHub'), true),
    access,
    allowedWorkspaces: params
      .getAll('allowWorkspace')
      .map((item) => item.trim())
      .filter(Boolean),
    excludedWorkspaces: params
      .getAll('excludeWorkspace')
      .map((item) => item.trim())
      .filter(Boolean),
    allowedSessionIds: params
      .getAll('allowSession')
      .map((item) => item.trim())
      .filter(Boolean),
    disallowedTools: params
      .getAll('disallowTool')
      .map((item) => item.trim())
      .filter(Boolean),
    allowAutoUpdate: parseBoolParam(params.get('allowAutoUpdate'), false),
    allowPlugins: parseBoolParam(params.get('allowPlugins'), false),
    ...(safeReturnUrl && { returnUrl: safeReturnUrl }),
    ...(rawReturnUrl && !safeReturnUrl && { rejectedReturnUrl: true }),
  };
}
