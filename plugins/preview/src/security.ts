import { PierError } from '@ai-pier/core';
import { previewLimits } from './model.ts';

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

export interface ValidatedPreviewTarget {
  protocol: 'http:' | 'https:';
  host: '127.0.0.1' | 'localhost' | '[::1]';
  port: number;
  path: string;
  url: string;
}

export interface PreviewSecurityPolicy {
  /** Listening ports belonging to Pier itself or otherwise explicitly denied. */
  blockedPorts?: Iterable<number>;
  /** Optional explicitly-confirmed privileged ports (< 1024) permitted on loopback. */
  allowedPorts?: Iterable<number>;
}

function forbidden(message: string): never {
  throw new PierError('preview_target_forbidden', message, 403);
}

/**
 * Extract the literal host token from a raw URL string BEFORE WHATWG URL normalization.
 * This blocks integer/octal/hex/short-form IP encodings (e.g. `2130706433`, `0x7f000001`,
 * `0177.0.0.1`, `127.1`) and backslash/userinfo tricks that `new URL()` would silently rewrite
 * into `127.0.0.1`.
 */
function extractRawAuthorityHost(rawUrl: string): string | null {
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(rawUrl);
  if (!schemeMatch) return null;
  const rest = rawUrl.slice(schemeMatch[0].length);
  // Disallow backslashes anywhere in authority (WHATWG normalizes `\` to `/`).
  const firstSlash = rest.search(/[/?#]/);
  const authority = firstSlash === -1 ? rest : rest.slice(0, firstSlash);
  if (!authority || authority.includes('\\') || authority.includes('@')) return null;
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close === -1) return null;
    const tail = authority.slice(close + 1);
    if (tail && !/^:\d+$/.test(tail)) return null;
    return authority.slice(0, close + 1).toLowerCase();
  }
  const colon = authority.indexOf(':');
  if (colon !== -1) {
    const portPart = authority.slice(colon + 1);
    if (!/^\d+$/.test(portPart)) return null;
    return authority.slice(0, colon).toLowerCase();
  }
  return authority.toLowerCase();
}

function normalizePath(rawPath?: string): string {
  if (rawPath === undefined || rawPath === '') return '/';
  const trimmed = rawPath.trim();
  if (!trimmed) return '/';
  if (/[\r\n\0]/.test(trimmed)) forbidden('预览路径包含非法控制字符。');
  // Prevent scheme-relative or protocol injection like `//example.com` or `javascript:...`.
  if (trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    forbidden('预览路径必须为本机相对路径，禁止跳转到外部来源。');
  }
  return trimmed.startsWith('/') ? trimmed : '/' + trimmed;
}

function validatePort(port: number, policy: PreviewSecurityPolicy): number {
  if (!Number.isInteger(port) || port < 1 || port > previewLimits.maxPort) {
    forbidden(`非法端口号：${String(port)}。仅允许有效的本机回环端口。`);
  }
  const blocked = new Set<number>(policy.blockedPorts ?? []);
  if (blocked.has(port)) {
    forbidden(`禁止预览 Pier 自身监听端口（:${port}），防止递归回环。`);
  }
  const allowedExtra = new Set<number>(policy.allowedPorts ?? []);
  if (port < previewLimits.minPort && !allowedExtra.has(port)) {
    forbidden(
      `端口 :${port} 属于系统保留端口，仅允许本机回环端口 ${previewLimits.minPort}..${previewLimits.maxPort} 或经显式确认的本机端口。`,
    );
  }
  return port;
}

/**
 * Strictly validate an absolute HTTP(S) URL targeting ONLY local loopback (`127.0.0.1`,
 * `localhost`, `[::1]`) with an explicit allowed port and excluding Pier's own ports.
 */
export function validatePreviewUrl(
  rawUrl: string,
  policy: PreviewSecurityPolicy = {},
): ValidatedPreviewTarget {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    forbidden('预览地址不能为空或包含非法控制字符。');
  }
  // Explicitly block dangerous schemes before parsing.
  const schemeProbe = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (!schemeProbe) {
    forbidden('预览地址必须包含明确的 http:// 或 https:// 协议。');
  }
  const rawScheme = schemeProbe[1].toLowerCase() + ':';
  if (!ALLOWED_PROTOCOLS.has(rawScheme)) {
    forbidden(`禁止使用 ${rawScheme} 协议进行预览，仅允许本机 http:// 或 https:// 回环地址。`);
  }
  const rawHost = extractRawAuthorityHost(trimmed);
  if (!rawHost || !ALLOWED_LOOPBACK_HOSTS.has(rawHost)) {
    forbidden(
      '出于防 SSRF 安全限制，仅允许预览本机回环地址（127.0.0.1、localhost、[ ::1 ]），已拦截外部主机或内网地址。',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    forbidden('预览地址格式无效。');
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    forbidden(`禁止使用 ${parsed.protocol} 协议进行预览。`);
  }
  if (parsed.username || parsed.password) {
    forbidden('预览地址不允许携带认证凭据。');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(hostname) || hostname !== rawHost) {
    forbidden('出于防 SSRF 安全限制，仅允许预览本机回环地址（127.0.0.1、localhost、[ ::1 ]）。');
  }
  if (!parsed.port) {
    forbidden(
      `必须显式指定合法的本机端口号（${previewLimits.minPort}..${previewLimits.maxPort}）。`,
    );
  }
  const port = validatePort(Number(parsed.port), policy);
  const path = `${parsed.pathname || '/'}${parsed.search}${parsed.hash}`;
  return {
    protocol: parsed.protocol as 'http:' | 'https:',
    host: hostname as '127.0.0.1' | 'localhost' | '[::1]',
    port,
    path,
    url: `${parsed.protocol}//${hostname}:${port}${path}`,
  };
}

/**
 * Parse and validate user-supplied target fields (`url` OR `host` + `port` + `path`).
 * Convenient shorthand like `localhost:5173/app` or `127.0.0.1:3000` is accepted ONLY when
 * its host is an exact loopback host and has an explicit port.
 */
export function resolvePreviewTargetInput(
  input: { url?: string; host?: string; port?: number; path?: string },
  policy: PreviewSecurityPolicy = {},
): ValidatedPreviewTarget {
  if (input.url !== undefined && input.url.trim() !== '') {
    const raw = input.url.trim();
    // If it starts with a scheme (including file:, javascript:, data:, ftp:, etc.), validate verbatim!
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
      // Distinguish `localhost:3000/foo` from `javascript:alert(1)` / `file:///etc/passwd` / `http://...`.
      const isLoopbackShorthand = /^(?:localhost|127\.0\.0\.1|\[::1\]):\d+(?:[/?#].*)?$/i.test(raw);
      const candidate = isLoopbackShorthand ? `http://${raw}` : raw;
      return validatePreviewUrl(candidate, policy);
    }
    // Plain host:port or host/path without scheme: prepend http:// so non-loopback hosts still fail with 403.
    if (raw.startsWith('//')) {
      forbidden('禁止使用协议相对 URL 进行预览。');
    }
    // Pure port shorthand like "5173" or ":5173"
    const portOnly = /^:?(\d{1,5})(\/.*)?$/.exec(raw);
    if (portOnly) {
      const port = validatePort(Number(portOnly[1]), policy);
      const path = normalizePath(portOnly[2] ?? input.path);
      return validatePreviewUrl(`http://127.0.0.1:${port}${path}`, policy);
    }
    return validatePreviewUrl(`http://${raw}`, policy);
  }

  if (input.port === undefined) {
    forbidden('请指定本机回环端口号或本地预览 URL（如 localhost:5173）。');
  }
  const rawHost = (input.host ?? '127.0.0.1').trim().toLowerCase();
  const normalizedHost = rawHost === '::1' ? '[::1]' : rawHost;
  if (!ALLOWED_LOOPBACK_HOSTS.has(normalizedHost)) {
    forbidden(
      '出于防 SSRF 安全限制，仅允许预览本机回环地址（127.0.0.1、localhost、[ ::1 ]），已拦截外部主机或内网地址。',
    );
  }
  const port = validatePort(input.port, policy);
  const path = normalizePath(input.path);
  return validatePreviewUrl(`http://${normalizedHost}:${port}${path}`, policy);
}

/**
 * Determine whether an in-browser subresource/navigation request inside Playwright should be
 * allowed. Top-level navigations MUST always pass strict loopback validation; non-navigation
 * subresources additionally allow `data:` and `blob:` for inline images/fonts/workers.
 */
export function isAllowedBrowserRequest(
  rawUrl: string,
  isNavigation: boolean,
  policy: PreviewSecurityPolicy = {},
): boolean {
  const lower = rawUrl.trim().toLowerCase();
  if (lower === 'about:blank') return true;
  if (!isNavigation && (lower.startsWith('data:') || lower.startsWith('blob:'))) {
    return true;
  }
  try {
    validatePreviewUrl(rawUrl, policy);
    return true;
  } catch {
    return false;
  }
}

/** Collect Pier's own listening port(s) from Fastify server, socket, Host header, env, and options. */
export function collectSelfPorts(sources: {
  serverAddress?: unknown;
  socketLocalPort?: number;
  hostHeader?: string;
  envPort?: string;
  extraBlockedPorts?: Iterable<number>;
}): Set<number> {
  const ports = new Set<number>();
  const add = (value: unknown) => {
    const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
    if (Number.isInteger(n) && n >= 1 && n <= previewLimits.maxPort) ports.add(n);
  };
  if (
    sources.serverAddress &&
    typeof sources.serverAddress === 'object' &&
    'port' in sources.serverAddress
  ) {
    add((sources.serverAddress as { port?: unknown }).port);
  }
  add(sources.socketLocalPort);
  if (sources.hostHeader) {
    const m = /:(\d+)$/.exec(sources.hostHeader.trim());
    if (m) add(m[1]);
  }
  if (sources.envPort) add(sources.envPort);
  if (sources.extraBlockedPorts) {
    for (const port of sources.extraBlockedPorts) add(port);
  }
  return ports;
}
