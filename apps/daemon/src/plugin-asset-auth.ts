import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { normalizePublicBasePath } from './config.ts';

export const pluginAssetRoot = '/api/plugins/';
export const pluginAssetRoutes = ['/plugins/:id/web/entry.js', '/plugins/:id/web/style.css'];
export type PluginAssetScope = 'admin' | 'user';

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  return raw.split(',', 1)[0].replace(/^[ \t]+|[ \t]+$/g, '');
}

export function resolveCookieBasePath(
  req: FastifyRequest,
  staticBasePath: string,
  trustForwardedPrefix: boolean,
): string {
  if (!trustForwardedPrefix) return staticBasePath;
  const candidate = firstHeaderValue(req.headers['x-forwarded-prefix']);
  if (!candidate) return staticBasePath;
  try {
    return normalizePublicBasePath(candidate);
  } catch {
    return staticBasePath;
  }
}

export function isSecureAssetRequest(req: FastifyRequest, trustForwardedPrefix: boolean): boolean {
  if (req.protocol === 'https') return true;
  if (!trustForwardedPrefix) return false;
  return firstHeaderValue(req.headers['x-forwarded-proto'])?.toLowerCase() === 'https';
}

export function signAssetExpiry(key: string, scope: PluginAssetScope, expires: string) {
  return createHmac('sha256', key).update(`plugin-assets:${scope}:${expires}`).digest('hex');
}

export function formatClearPluginAssetCookie(
  req: FastifyRequest,
  staticBasePath: string,
  trustForwardedPrefix: boolean,
): string {
  const cookiePath =
    resolveCookieBasePath(req, staticBasePath, trustForwardedPrefix) + pluginAssetRoot;
  const secureAttr = isSecureAssetRequest(req, trustForwardedPrefix) ? '; Secure' : '';
  return `pier_assets=; Path=${cookiePath}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict${secureAttr}`;
}

export function authorizedAsset(req: FastifyRequest, key: string): PluginAssetScope | undefined {
  if (
    req.method !== 'GET' ||
    !pluginAssetRoutes.some((route) => req.routeOptions.url === '/api' + route)
  )
    return undefined;
  const match = /(?:^|;\s*)pier_assets=(admin|user)\.(\d+)\.([a-f0-9]{64})(?:;|$)/.exec(
    req.headers.cookie ?? '',
  );
  if (!match) return undefined;
  const scope = match[1] as PluginAssetScope;
  const expires = match[2];
  const signature = Buffer.from(match[3]);
  const expected = Buffer.from(signAssetExpiry(key, scope, expires));
  if (
    !Number.isFinite(Number(expires)) ||
    Number(expires) <= Date.now() ||
    signature.length !== expected.length ||
    !timingSafeEqual(signature, expected)
  )
    return undefined;
  return scope;
}
