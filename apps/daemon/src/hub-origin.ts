import { PierError } from '@ai-pier/core';

export function hubOrigin(value: string) {
  const raw = value.trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PierError('invalid_hub', '请输入有效的工作区地址。', 400);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new PierError('invalid_hub', '工作区地址须使用 HTTPS；本机环回地址可使用 HTTP。', 400);
  }
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd < 0) {
    throw new PierError('invalid_hub', '请输入有效的工作区地址。', 400);
  }
  const pathStart = raw.indexOf('/', schemeEnd + 3);
  const rawPath = pathStart >= 0 ? raw.slice(pathStart) : '';
  if (
    rawPath &&
    (rawPath.includes('\\') ||
      rawPath.includes('//') ||
      /(?:^|\/)\.\.?(?:\/|$)/.test(rawPath) ||
      /%2e/i.test(rawPath) ||
      /%2f/i.test(rawPath) ||
      /%5c/i.test(rawPath) ||
      /[\s\u0000-\u001f\u007f]/.test(rawPath))
  ) {
    throw new PierError('invalid_hub', '工作区地址路径前缀无效。', 400);
  }
  if (url.pathname.includes('//')) {
    throw new PierError('invalid_hub', '工作区地址路径前缀无效。', 400);
  }
  const cleanPath = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '');
  if (cleanPath.endsWith('/') || /(?:^|\/)\.\.?(?:\/|$)/.test(cleanPath)) {
    throw new PierError('invalid_hub', '工作区地址路径前缀无效。', 400);
  }
  return `${url.origin}${cleanPath}`;
}

export function hubUrl(origin: string, path: string): URL {
  const base = hubOrigin(origin);
  const suffix = path.startsWith('/') ? path : '/' + path;
  return new URL(base + suffix);
}

export function hubWsUrl(origin: string, path: string): URL {
  const url = hubUrl(origin, path);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url;
}

/** Validate an optional Hub console URL (`http:` or `https:` without credentials). */
export function validateConsoleUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new PierError('invalid_console_url', '控制台地址格式无效。', 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PierError('invalid_console_url', '请输入有效的 http(s) 控制台地址。', 400);
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username ||
    parsed.password
  ) {
    throw new PierError('invalid_console_url', '控制台地址仅支持 http(s) 协议且不得含凭证。', 400);
  }
  return parsed.href;
}
