import { timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { PierError, type PierEvent } from '@ai-pier/core';
import { parseRemote, type DeviceHub } from './device-hub.ts';
import { resolveSelfOrigin } from './origin-policy.ts';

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

export function checkRequestOrigin(
  req: FastifyRequest,
  allowedOrigins: ReadonlySet<string>,
): { allowed: boolean; corsOrigin?: string } {
  const origin = req.headers.origin;
  if (!origin) return { allowed: true };
  const selfOrigin = resolveSelfOrigin({
    protocol: req.protocol,
    host: req.headers.host,
    remoteAddress: req.raw.socket?.remoteAddress,
    forwardedProto: req.headers['x-forwarded-proto'],
  });
  if (selfOrigin && origin === selfOrigin) return { allowed: true };
  if (allowedOrigins.has(origin)) return { allowed: true, corsOrigin: origin };
  return { allowed: false };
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
