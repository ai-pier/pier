import { createHmac } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import type {
  HubAuthPolicy,
  HubEnrollAuthResult,
  HubEventListener,
  HubPrincipal,
} from './hub-policy.ts';

export interface WebhookHubPolicyOptions {
  /** Optional explicit cross-origin allowlist (e.g. `['https://app.example.com']`). */
  allowedOrigins?: readonly string[];
  /** Optional server-to-server admin Bearer tokens. */
  serviceTokens?: readonly string[];
  /** HTTP POST endpoint receiving caller auth headers/cookie and returning `{ principal: { id, role, metadata? } | null }`. */
  authResolveUrl?: string;
  /** HTTP POST endpoint receiving `{ bearerToken, deviceId, name }` and returning `{ ownerId, name? } | { ownerId: null }`. */
  enrollAuthUrl?: string;
  /** HTTP POST endpoint receiving `{ principal, action, sessionId, deviceId, ownerId }` and returning `{ allowed: boolean }`. */
  sessionAclUrl?: string;
  /** HTTP POST endpoint receiving `{ event, metadata }` asynchronously for every committed Pier event. */
  eventWebhookUrl?: string;
  /** Optional shared secret used to sign webhook requests with `X-Pier-Webhook-Signature: sha256=<hex>`. */
  webhookSecret?: string;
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

async function postWebhookJson<T>(
  url: string,
  payload: object,
  options: { secret?: string; timeoutMs: number; fetchImpl: typeof fetch },
): Promise<T | undefined> {
  const body = JSON.stringify(payload);
  const res = await options.fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...signatureHeader(body, options.secret),
    },
    body,
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  if (!res.ok) return undefined;
  return (await res.json()) as T;
}

function pickForwardHeaders(req: FastifyRequest): Record<string, string> {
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
  const timeoutMs = options.timeoutMs ?? 5000;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const secret = options.webhookSecret?.trim() || undefined;

  return {
    ...(options.allowedOrigins?.length && { allowedOrigins: options.allowedOrigins }),
    ...(options.serviceTokens?.length && { serviceTokens: options.serviceTokens }),
    ...(authResolveUrl && {
      async resolvePrincipal(req): Promise<HubPrincipal | undefined> {
        const headers = pickForwardHeaders(req);
        if (!Object.keys(headers).length) return undefined;
        try {
          const data = await postWebhookJson<{ principal?: HubPrincipal | null }>(
            authResolveUrl,
            {
              method: req.method,
              path: req.url.split('?', 1)[0],
              headers,
            },
            { secret, timeoutMs, fetchImpl },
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
              headers: pickForwardHeaders(input.request),
            },
            { secret, timeoutMs, fetchImpl },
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
        try {
          const data = await postWebhookJson<{ allowed?: boolean }>(
            sessionAclUrl,
            { principal, action, ...context },
            { secret, timeoutMs, fetchImpl },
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
