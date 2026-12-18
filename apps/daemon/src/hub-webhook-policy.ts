import { createHmac } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import type {
  HubAuthPolicy,
  HubEnrollAuthResult,
  HubEventListener,
  HubPrincipal,
} from './hub-policy.ts';

export const FORBIDDEN_WEBHOOK_FORWARD_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
]);

export const FORBIDDEN_WEBHOOK_FORWARD_PREFIXES: readonly string[] = ['x-forwarded-', 'x-pier-'];

const HTTP_HEADER_NAME_PATTERN = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;

/**
 * Returns true if a header name is unconditionally blocked from outbound webhook forwarding
 * to prevent credential leaks, host/framing smuggling, or X-Pier-* signature spoofing.
 */
export function isForbiddenWebhookForwardHeader(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower || !HTTP_HEADER_NAME_PATTERN.test(lower)) return true;
  if (FORBIDDEN_WEBHOOK_FORWARD_HEADERS.has(lower)) return true;
  return FORBIDDEN_WEBHOOK_FORWARD_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Case-insensitively normalize and sanitize configured webhook forward header names,
 * silently dropping any empty, invalid, or hardcoded forbidden headers.
 */
export function normalizeWebhookForwardHeaders(headers?: readonly string[]): string[] {
  if (!headers?.length) return [];
  const normalized = new Set<string>();
  for (const raw of headers) {
    if (typeof raw !== 'string') continue;
    const lower = raw.trim().toLowerCase();
    if (!lower || isForbiddenWebhookForwardHeader(lower)) continue;
    normalized.add(lower);
  }
  return [...normalized];
}

export interface WebhookHubPolicyOptions {
  /** Optional explicit cross-origin allowlist (e.g. `['https://app.example.com']`). */
  allowedOrigins?: readonly string[];
  /** Optional server-to-server admin Bearer tokens. */
  serviceTokens?: readonly string[];
  /** HTTP POST endpoint receiving caller auth headers/cookie and returning `{ principal: { id, role, metadata? } | null }`. */
  authResolveUrl?: string;
  /** HTTP POST endpoint receiving `{ bearerToken, deviceId, name }` and returning `{ ownerId, name? } | { ownerId: null }`. */
  enrollAuthUrl?: string;
  /** HTTP POST endpoint receiving `{ principal, action, sessionId, deviceId, ownerId }` (`action`: `'read' | 'reply' | 'manage' | 'mention' | 'fork-readonly'`) and returning `{ allowed: boolean }`. */
  sessionAclUrl?: string;
  /** HTTP POST endpoint receiving `{ principal, action, pluginId, resourceType, resourceId, ownerId, scopeKey }` and returning `{ allowed: boolean }`. */
  resourceAclUrl?: string;
  /** HTTP POST endpoint receiving `{ event, metadata }` asynchronously for every committed Pier event. */
  eventWebhookUrl?: string;
  /** Optional shared secret used to sign webhook requests with `X-Pier-Webhook-Signature: sha256=<hex>`. */
  webhookSecret?: string;
  /**
   * Optional allowlist of safe inbound HTTP headers (case-insensitive) to forward on outbound
   * synchronous auth/enroll/ACL webhook requests (e.g. canary lane or distributed tracing headers).
   * Sensitive headers (`authorization`, `cookie`, `host`, `content-length`, `transfer-encoding`,
   * `connection`, `x-forwarded-*`, `x-pier-*`) are unconditionally stripped even if configured.
   */
  webhookForwardHeaders?: readonly string[];
  /** Request timeout in milliseconds (default 5000). */
  timeoutMs?: number;
  /** Optional custom fetch implementation (defaults to global `fetch`). */
  fetch?: typeof fetch;
}

function validateWebhookUrl(raw: string | undefined, label: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PierError('invalid_webhook_url', `${label} 不是有效的 URL。`, 400);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new PierError('invalid_webhook_url', `${label} 仅支持 http 或 https 协议。`, 400);
  }
  return parsed.href;
}

function signatureHeader(body: string, secret?: string): Record<string, string> {
  if (!secret) return {};
  const mac = createHmac('sha256', secret).update(body).digest('hex');
  return { 'x-pier-webhook-signature': 'sha256=' + mac };
}

function pickSafeForwardedHeaders(
  req: FastifyRequest | undefined,
  allowlist: ReadonlySet<string>,
): Record<string, string> {
  if (!req || !allowlist.size) return {};
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(req.headers)) {
    const key = rawKey.toLowerCase();
    if (!allowlist.has(key) || isForbiddenWebhookForwardHeader(key)) continue;
    const value = Array.isArray(rawValue)
      ? rawValue
          .map((item) => item.trim())
          .filter(Boolean)
          .join(', ')
      : typeof rawValue === 'string'
        ? rawValue.trim()
        : '';
    if (!value || /[\r\n]/.test(value)) continue;
    out[key] = value;
  }
  return out;
}

async function postWebhookJson<T>(
  url: string,
  payload: object,
  options: {
    secret?: string;
    timeoutMs: number;
    fetchImpl: typeof fetch;
    forwardedHeaders?: Record<string, string>;
  },
): Promise<T | undefined> {
  const body = JSON.stringify(payload);
  const res = await options.fetchImpl(url, {
    method: 'POST',
    headers: {
      ...options.forwardedHeaders,
      'content-type': 'application/json',
      ...signatureHeader(body, options.secret),
    },
    body,
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  if (!res.ok) return undefined;
  return (await res.json()) as T;
}

function pickAuthPayloadHeaders(req: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of [
    'authorization',
    'cookie',
    'x-forwarded-user',
    'x-forwarded-email',
    'origin',
  ]) {
    const val = req.headers[key];
    if (typeof val === 'string' && val.trim()) out[key] = val;
  }
  return out;
}

/** Build a `HubAuthPolicy` backed by HTTP webhooks for stateless / non-Node-24 host platforms. */
export function createWebhookHubPolicy(options: WebhookHubPolicyOptions): HubAuthPolicy {
  const authResolveUrl = validateWebhookUrl(options.authResolveUrl, 'authResolveUrl');
  const enrollAuthUrl = validateWebhookUrl(options.enrollAuthUrl, 'enrollAuthUrl');
  const sessionAclUrl = validateWebhookUrl(options.sessionAclUrl, 'sessionAclUrl');
  const resourceAclUrl = validateWebhookUrl(options.resourceAclUrl, 'resourceAclUrl');
  const timeoutMs = options.timeoutMs ?? 5000;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const secret = options.webhookSecret?.trim() || undefined;
  const forwardAllowlist = new Set(normalizeWebhookForwardHeaders(options.webhookForwardHeaders));

  return {
    webhookForwardHeaders: [...forwardAllowlist],
    ...(options.allowedOrigins?.length && { allowedOrigins: options.allowedOrigins }),
    ...(options.serviceTokens?.length && { serviceTokens: options.serviceTokens }),
    ...(authResolveUrl && {
      async resolvePrincipal(req): Promise<HubPrincipal | undefined> {
        const headers = pickAuthPayloadHeaders(req);
        if (!Object.keys(headers).length) return undefined;
        try {
          const data = await postWebhookJson<{ principal?: HubPrincipal | null }>(
            authResolveUrl,
            {
              method: req.method,
              path: req.url.split('?', 1)[0],
              headers,
            },
            {
              secret,
              timeoutMs,
              fetchImpl,
              forwardedHeaders: pickSafeForwardedHeaders(req, forwardAllowlist),
            },
          );
          const p = data?.principal;
          if (!p || typeof p.id !== 'string' || !p.id.trim()) return undefined;
          if (p.role !== 'admin' && p.role !== 'user') return undefined;
          return {
            id: p.id.trim(),
            role: p.role,
            ...(p.metadata && typeof p.metadata === 'object' ? { metadata: p.metadata } : {}),
          };
        } catch {
          return undefined;
        }
      },
    }),
    ...(enrollAuthUrl && {
      async authenticateEnroll(input): Promise<HubEnrollAuthResult | undefined> {
        try {
          const data = await postWebhookJson<{ ownerId?: string | null; name?: string }>(
            enrollAuthUrl,
            {
              bearerToken: input.bearerToken,
              deviceId: input.deviceId,
              name: input.name,
              headers: pickAuthPayloadHeaders(input.request),
            },
            {
              secret,
              timeoutMs,
              fetchImpl,
              forwardedHeaders: pickSafeForwardedHeaders(input.request, forwardAllowlist),
            },
          );
          if (!data?.ownerId || typeof data.ownerId !== 'string' || !data.ownerId.trim()) {
            return undefined;
          }
          return {
            ownerId: data.ownerId.trim(),
            ...(typeof data.name === 'string' && data.name.trim()
              ? { name: data.name.trim() }
              : {}),
          };
        } catch {
          return undefined;
        }
      },
    }),
    ...(sessionAclUrl && {
      async authorizeSession(principal, action, context): Promise<boolean> {
        const { request, ...aclContext } = context;
        try {
          const data = await postWebhookJson<{ allowed?: boolean }>(
            sessionAclUrl,
            { principal, action, ...aclContext },
            {
              secret,
              timeoutMs,
              fetchImpl,
              forwardedHeaders: pickSafeForwardedHeaders(request, forwardAllowlist),
            },
          );
          return data?.allowed === true;
        } catch {
          return false;
        }
      },
    }),
    ...(resourceAclUrl && {
      async authorizeResource(principal, action, context): Promise<boolean> {
        const { request, ...aclContext } = context;
        try {
          const data = await postWebhookJson<{ allowed?: boolean }>(
            resourceAclUrl,
            { principal, action, ...aclContext },
            {
              secret,
              timeoutMs,
              fetchImpl,
              forwardedHeaders: pickSafeForwardedHeaders(request, forwardAllowlist),
            },
          );
          return data?.allowed === true;
        } catch {
          return false;
        }
      },
    }),
  };
}

/** Build an HMAC-signed asynchronous HTTP webhook listener for Hub events (`turn.completed`, `session.activity`, etc.). */
export function createWebhookEventListener(
  options: Pick<
    WebhookHubPolicyOptions,
    'eventWebhookUrl' | 'webhookSecret' | 'timeoutMs' | 'fetch'
  >,
): HubEventListener | undefined {
  const eventWebhookUrl = validateWebhookUrl(options.eventWebhookUrl, 'eventWebhookUrl');
  if (!eventWebhookUrl) return undefined;
  const timeoutMs = options.timeoutMs ?? 5000;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const secret = options.webhookSecret?.trim() || undefined;
  return async (event, metadata) => {
    const body = JSON.stringify({ event, metadata });
    await fetchImpl(eventWebhookUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...signatureHeader(body, secret),
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  };
}
