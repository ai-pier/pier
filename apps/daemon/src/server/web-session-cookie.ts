import type { FastifyReply, FastifyRequest } from 'fastify';
import { firstHeaderValue, resolveEffectiveProtocol } from '../origin-policy.ts';
import { resolveCookieBasePath } from '../plugin-asset-auth.ts';
import { TOKEN_43_REGEX } from '../storage/journal-logic.ts';
import {
  WEB_SESSION_COOKIE_MAX_AGE_SECONDS,
  WEB_SESSION_COOKIE_NAME,
} from '../storage/web-session-logic.ts';

export interface WebSessionCookieOptions {
  readonly publicBasePath: string;
  readonly trustForwardedPrefix: boolean;
}

export const WEB_SESSION_COOKIE_PATH_SUFFIX = '/api/access/session';

/**
 * Determine whether the `Secure` attribute should be emitted on `pier_refresh`.
 * True for direct TLS, trusted loopback TLS proxies (such as built-in LAN HTTPS),
 * and deployments explicitly configured with `trustForwardedPrefix: true`.
 * False for plain HTTP over loopback or private LAN addresses so HTTP browsers still persist.
 */
export function isSecureWebSessionRequest(
  req: FastifyRequest,
  trustForwardedPrefix: boolean,
): boolean {
  const effective = resolveEffectiveProtocol({
    protocol: req.protocol,
    remoteAddress: req.raw.socket?.remoteAddress,
    forwardedProto: req.headers['x-forwarded-proto'],
  });
  if (effective === 'https') return true;
  if (!trustForwardedPrefix) return false;
  return firstHeaderValue(req.headers['x-forwarded-proto'])?.toLowerCase() === 'https';
}

export function resolveWebSessionCookiePath(
  req: FastifyRequest,
  options: WebSessionCookieOptions,
): string {
  const basePath = resolveCookieBasePath(req, options.publicBasePath, options.trustForwardedPrefix);
  return `${basePath}${WEB_SESSION_COOKIE_PATH_SUFFIX}`;
}

export function formatWebSessionRefreshCookie(
  refreshToken: string,
  req: FastifyRequest,
  options: WebSessionCookieOptions,
  maxAgeSeconds = WEB_SESSION_COOKIE_MAX_AGE_SECONDS,
): string {
  const path = resolveWebSessionCookiePath(req, options);
  const clampedMaxAge = Math.max(
    1,
    Math.min(WEB_SESSION_COOKIE_MAX_AGE_SECONDS, Math.trunc(maxAgeSeconds)),
  );
  const secureAttr = isSecureWebSessionRequest(req, options.trustForwardedPrefix) ? '; Secure' : '';
  return `${WEB_SESSION_COOKIE_NAME}=${refreshToken}; Path=${path}; Max-Age=${clampedMaxAge}; HttpOnly; SameSite=Lax${secureAttr}`;
}

export function formatClearWebSessionCookie(
  req: FastifyRequest,
  options: WebSessionCookieOptions,
): string {
  const path = resolveWebSessionCookiePath(req, options);
  const secureAttr = isSecureWebSessionRequest(req, options.trustForwardedPrefix) ? '; Secure' : '';
  return `${WEB_SESSION_COOKIE_NAME}=; Path=${path}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax${secureAttr}`;
}

export function appendSetCookieHeader(reply: FastifyReply, cookie: string): void {
  const existing = reply.getHeader('set-cookie');
  if (!existing) {
    reply.header('Set-Cookie', cookie);
  } else if (Array.isArray(existing)) {
    reply.header('Set-Cookie', [...existing, cookie]);
  } else {
    reply.header('Set-Cookie', [String(existing), cookie]);
  }
}

export function hasRawWebSessionCookie(req: FastifyRequest): boolean {
  const header = req.headers.cookie;
  if (typeof header !== 'string' || !header) return false;
  return header
    .split(';')
    .some(
      (part) => part.slice(0, Math.max(0, part.indexOf('='))).trim() === WEB_SESSION_COOKIE_NAME,
    );
}

export function readWebSessionRefreshCookie(req: FastifyRequest): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== 'string' || !header) return undefined;
  const parts = header.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name !== WEB_SESSION_COOKIE_NAME) continue;
    let value = part.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    if (TOKEN_43_REGEX.test(value)) return value;
    return undefined;
  }
  return undefined;
}
