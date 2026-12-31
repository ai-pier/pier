import { timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { PierError, type PierEvent } from '@ai-pier/core';
import { parseRemote, type DeviceHub } from './device-hub.ts';
import {
  extractRefererOrigin,
  normalizeHttpOrigin,
  resolveSelfOrigin,
  type HeaderValue,
} from './origin-policy.ts';

export interface HubPrincipal {
  /** Stable host-defined user or service identifier (matched against device `ownerId`). */
  id: string;
  /**
   * `'admin'` has hub-wide visibility (default standalone mode).
   * `'user'` is strictly isolated to devices and sessions owned by `id`, unless `authorizeSession` allows access.
   */
  role: 'admin' | 'user';
  /** Optional host metadata forwarded into `authorizeSession`. */
  metadata?: Record<string, unknown>;
}

export type HubSessionAction = 'read' | 'reply' | 'manage' | 'mention' | 'fork-readonly';

export interface HubSessionAuthContext {
  sessionId: string;
  deviceId?: string;
  ownerId?: string;
  /** Optional inbound HTTP request (for forwarding allowlisted trace/routing headers to ACL webhooks). */
  request?: FastifyRequest;
}

export type HubResourceAction = 'read' | 'write' | 'manage';

export interface HubResourceAuthContext {
  pluginId: string;
  resourceType: string;
  resourceId: string;
  ownerId?: string;
  scopeKey?: string;
  /** Optional inbound HTTP request (for forwarding allowlisted trace/routing headers to ACL webhooks). */
  request?: FastifyRequest;
}

export interface HubEnrollAuthInput {
  request: FastifyRequest;
  bearerToken?: string;
  deviceId: string;
  name: string;
}

export interface HubEnrollAuthResult {
  ownerId: string;
  /** Optional canonical display name override assigned by the host. */
  name?: string;
}

export interface HubAuthPolicy {
  /**
   * Resolve a host-authenticated caller (e.g. SSO session cookie, JWT, reverse-proxy identity).
   * Return `undefined` to fall back to standard Pier auth (master token, password session, share/grant).
   */
  resolvePrincipal?: (
    request: FastifyRequest,
  ) => HubPrincipal | undefined | Promise<HubPrincipal | undefined>;

  /**
   * Fine-grained authorization callback for `role: 'user'` callers accessing a specific session.
   * When omitted, access is granted strictly when `context.ownerId === principal.id`.
   */
  authorizeSession?: (
    principal: HubPrincipal,
    action: HubSessionAction,
    context: HubSessionAuthContext,
  ) => boolean | Promise<boolean>;

  /**
   * Fine-grained authorization callback for `role: 'user'` callers accessing a plugin-owned resource
   * when `context.ownerId !== principal.id`. When omitted, non-owner access fails closed.
   */
  authorizeResource?: (
    principal: HubPrincipal,
    action: HubResourceAction,
    context: HubResourceAuthContext,
  ) => boolean | Promise<boolean>;

  /**
   * Authenticate login-driven device enrollment (`POST /api/device-enroll`) without manual pairing codes.
   * Return `{ ownerId }` to bind the device to that user, or `undefined` to reject with 401.
   */
  authenticateEnroll?: (
    input: HubEnrollAuthInput,
  ) => HubEnrollAuthResult | undefined | Promise<HubEnrollAuthResult | undefined>;

  /**
   * Exact cross-origin allowlist (e.g. `['https://app.example.com']`). Wildcard `*` is rejected.
   */
  allowedOrigins?: readonly string[];

  /**
   * Additional server-to-server admin Bearer tokens checked in constant time.
   */
  serviceTokens?: readonly string[];

  /**
   * Normalized, safety-filtered inbound header names allowed to reach auth webhooks and to be
   * replayed on `host.requestAs` internal sub-requests. Absent or empty means no custom headers
   * are forwarded. Implementations that parse configuration should expose the normalized set so
   * the plugin host and the outbound webhook client share one source of truth.
   */
  webhookForwardHeaders?: readonly string[];
}

export interface HubEventMetadata {
  cwd: string;
  deviceId?: string;
  ownerId?: string;
  pluginId?: string;
}

export type HubEventListener = (
  event: PierEvent,
  metadata: HubEventMetadata,
) => void | Promise<void>;

export function normalizeAllowedOrigins(origins?: readonly string[]): Set<string> {
  const normalized = new Set<string>();
  for (const entry of origins ?? []) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed === '*') {
      throw new PierError('invalid_allowed_origin', 'allowedOrigins 不允许使用通配符 *。', 400);
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new PierError('invalid_allowed_origin', `无效的 allowedOrigin: ${trimmed}`, 400);
    }
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      (parsed.pathname !== '/' && parsed.pathname !== '') ||
      parsed.search ||
      parsed.hash
    ) {
      throw new PierError(
        'invalid_allowed_origin',
        `allowedOrigin 必须是不含路径的 http(s) origin: ${trimmed}`,
        400,
      );
    }
    normalized.add(parsed.origin);
  }
  return normalized;
}

function resolveRequestSelfOrigin(
  req: FastifyRequest,
  trustForwardedPrefix = false,
): string | undefined {
  return resolveSelfOrigin({
    protocol: req.protocol,
    host: req.headers.host,
    remoteAddress: req.raw.socket?.remoteAddress,
    forwardedProto: req.headers['x-forwarded-proto'],
    forwardedHost: req.headers['x-forwarded-host'],
    trustForwardedPrefix,
  });
}

function hasHeaderValue(value: HeaderValue): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  return Array.isArray(value) && value.length > 0;
}

function isJsonContentType(value: HeaderValue): boolean {
  if (typeof value !== 'string') return false;
  const mediaType = value.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType === 'application/json';
}

type ValidSecFetchSite = 'same-origin' | 'same-site' | 'cross-site' | 'none';

function parseSecFetchSite(value: HeaderValue): { value?: ValidSecFetchSite; invalid: boolean } {
  if (value === undefined) return { invalid: false };
  if (typeof value !== 'string') return { invalid: true };
  const normalized = value.trim().toLowerCase();
  if (!normalized) return { invalid: false };
  if (
    normalized === 'same-origin' ||
    normalized === 'same-site' ||
    normalized === 'cross-site' ||
    normalized === 'none'
  ) {
    return { value: normalized, invalid: false };
  }
  return { invalid: true };
}

export type BrowserAuthOriginDenialReason =
  | 'non_json_content_type'
  | 'invalid_sec_fetch_site'
  | 'cross_site_fetch_metadata'
  | 'same_site_fetch_metadata'
  | 'invalid_origin'
  | 'cross_origin_origin'
  | 'cross_origin_referer'
  | 'missing_self_origin'
  | 'missing_same_origin_signal'
  | 'opaque_null_origin_without_same_origin_signal';

export interface BrowserAuthOriginDiagnostics {
  hasOrigin: boolean;
  secFetchSite: ValidSecFetchSite | 'invalid' | null;
  hasSameOriginReferer: boolean;
}

export interface BrowserAuthOriginCheck {
  allowed: boolean;
  corsOrigin?: string;
  reason?: BrowserAuthOriginDenialReason;
  diagnostics: BrowserAuthOriginDiagnostics;
}

export interface RequestOriginOptions {
  /** Trust `X-Forwarded-Proto` and `X-Forwarded-Host` from non-loopback reverse proxies. */
  trustForwardedPrefix?: boolean;
}

export interface BrowserAuthOriginOptions extends RequestOriginOptions {
  /**
   * Permit headerless non-browser SDK clients that omit Origin, Sec-Fetch-Site, and Referer
   * (e.g. `/api/shares/:shareId/login` called via `PierClient`). Defaults to `false`.
   */
  allowHeaderlessClient?: boolean;
}

export function checkRequestOrigin(
  req: FastifyRequest,
  allowedOrigins: ReadonlySet<string>,
  options?: RequestOriginOptions,
): { allowed: boolean; corsOrigin?: string } {
  const rawOrigin = req.headers.origin;
  if (!rawOrigin) return { allowed: true };
  const normalizedOrigin = normalizeHttpOrigin(rawOrigin);
  if (!normalizedOrigin) return { allowed: false };
  const selfOrigin = resolveRequestSelfOrigin(req, options?.trustForwardedPrefix === true);
  if (selfOrigin && normalizedOrigin === selfOrigin) return { allowed: true };
  if (allowedOrigins.has(normalizedOrigin)) return { allowed: true, corsOrigin: normalizedOrigin };
  return { allowed: false };
}

/**
 * Single source of truth for CSRF/Origin verification on JSON POST browser authentication
 * endpoints (`/api/access/password/login`, `/api/access/redeem`, `/api/shares/:shareId/login`).
 *
 * Allows:
 * - Same-origin `Origin` (canonicalized for host case & default ports) without cross-site/same-site
 *   Fetch Metadata or cross-origin `Referer`;
 * - Explicitly allowlisted `allowedOrigins` (CORS);
 * - Missing or opaque `'null'` `Origin` (e.g. iOS WKWebView over self-signed LAN HTTPS) ONLY when
 *   `Content-Type` is `application/json`, `Sec-Fetch-Site` is not `cross-site`/`same-site`/invalid,
 *   any present `Referer` is strictly same-origin, AND there is positive same-origin proof
 *   (`Sec-Fetch-Site: same-origin` OR same-origin `Referer`).
 */
export function evaluateBrowserAuthRequest(
  req: FastifyRequest,
  allowedOrigins: ReadonlySet<string>,
  options: BrowserAuthOriginOptions = {},
): BrowserAuthOriginCheck {
  const rawOrigin = req.headers.origin;
  const hasOrigin = hasHeaderValue(rawOrigin);
  const isNullOrigin = typeof rawOrigin === 'string' && rawOrigin.trim().toLowerCase() === 'null';

  const secFetch = parseSecFetchSite(req.headers['sec-fetch-site']);
  const selfOrigin = resolveRequestSelfOrigin(req, options.trustForwardedPrefix === true);

  const rawReferer = req.headers.referer;
  const hasReferer = hasHeaderValue(rawReferer);
  const refererOrigin = extractRefererOrigin(rawReferer);
  const hasSameOriginReferer = Boolean(selfOrigin && refererOrigin && refererOrigin === selfOrigin);

  const diagnostics: BrowserAuthOriginDiagnostics = {
    hasOrigin,
    secFetchSite: secFetch.invalid ? 'invalid' : (secFetch.value ?? null),
    hasSameOriginReferer,
  };

  if (!isJsonContentType(req.headers['content-type'])) {
    return { allowed: false, reason: 'non_json_content_type', diagnostics };
  }

  if (secFetch.invalid) {
    return { allowed: false, reason: 'invalid_sec_fetch_site', diagnostics };
  }

  if (hasOrigin && !isNullOrigin) {
    const normalizedOrigin = normalizeHttpOrigin(rawOrigin);
    if (!normalizedOrigin) {
      return { allowed: false, reason: 'invalid_origin', diagnostics };
    }
    if (selfOrigin && normalizedOrigin === selfOrigin) {
      if (secFetch.value === 'cross-site') {
        return { allowed: false, reason: 'cross_site_fetch_metadata', diagnostics };
      }
      if (secFetch.value === 'same-site') {
        return { allowed: false, reason: 'same_site_fetch_metadata', diagnostics };
      }
      if (hasReferer && !hasSameOriginReferer) {
        return { allowed: false, reason: 'cross_origin_referer', diagnostics };
      }
      return { allowed: true, diagnostics };
    }
    if (allowedOrigins.has(normalizedOrigin)) {
      if (hasReferer && refererOrigin !== normalizedOrigin) {
        return { allowed: false, reason: 'cross_origin_referer', diagnostics };
      }
      return { allowed: true, corsOrigin: normalizedOrigin, diagnostics };
    }
    return { allowed: false, reason: 'cross_origin_origin', diagnostics };
  }

  // Origin is absent or opaque `'null'`.
  if (secFetch.value === 'cross-site') {
    return { allowed: false, reason: 'cross_site_fetch_metadata', diagnostics };
  }
  if (secFetch.value === 'same-site') {
    return { allowed: false, reason: 'same_site_fetch_metadata', diagnostics };
  }
  if (hasReferer && !hasSameOriginReferer) {
    return { allowed: false, reason: 'cross_origin_referer', diagnostics };
  }
  if (!selfOrigin) {
    return { allowed: false, reason: 'missing_self_origin', diagnostics };
  }
  if (secFetch.value === 'same-origin' || hasSameOriginReferer) {
    return { allowed: true, diagnostics };
  }
  if (!hasOrigin && !secFetch.value && !hasReferer && options.allowHeaderlessClient) {
    return { allowed: true, diagnostics };
  }
  return {
    allowed: false,
    reason: isNullOrigin
      ? 'opaque_null_origin_without_same_origin_signal'
      : 'missing_same_origin_signal',
    diagnostics,
  };
}

export function isAllowedBrowserAuthRequest(
  req: FastifyRequest,
  allowedOrigins: ReadonlySet<string>,
  options?: BrowserAuthOriginOptions,
): boolean {
  return evaluateBrowserAuthRequest(req, allowedOrigins, options).allowed;
}

export function prepareServiceTokens(tokens?: readonly string[]): Buffer[] {
  const out: Buffer[] = [];
  for (const token of tokens ?? []) {
    const trimmed = token.trim();
    if (trimmed) out.push(Buffer.from('Bearer ' + trimmed));
  }
  return out;
}

export function matchesServiceToken(
  authorizationHeader: string,
  serviceTokens: readonly Buffer[],
): boolean {
  if (!authorizationHeader || !serviceTokens.length) return false;
  const candidate = Buffer.from(authorizationHeader);
  let matched = false;
  for (const expected of serviceTokens) {
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      matched = true;
    }
  }
  return matched;
}

export async function resolveSessionOwner(
  hub: DeviceHub | undefined,
  sessionId: string,
): Promise<{ deviceId?: string; ownerId?: string }> {
  const remote = parseRemote(sessionId);
  if (!remote) return {};
  return {
    deviceId: remote.device,
    ownerId: (await hub?.store.get(remote.device))?.ownerId,
  };
}
