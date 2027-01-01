import { PierError } from '@ai-pier/core';
import type { PluginRequestAsInput, PluginSubject } from '@ai-pier/core/plugin';
import {
  isForbiddenWebhookForwardHeader,
  normalizeWebhookForwardHeaders,
} from '../hub-webhook-policy.ts';
import type { PluginServerHost } from '../plugin-server.ts';
import type { HookContext } from '../server.ts';

function compilePluginRoutePattern(routeUrl: string): RegExp {
  const escaped = routeUrl
    .split('/')
    .map((segment) =>
      segment.startsWith(':') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('/');
  return new RegExp('^' + escaped + '$');
}

function createRequestAsRoutes() {
  // Derive URL matching and the post-routing template check from the same per-server declarations.
  const templates = new Map<string, { method: string; pattern: RegExp }>();
  function allow(method: string, path: string) {
    templates.set(method + ':' + path, { method, pattern: compilePluginRoutePattern(path) });
  }
  allow('GET', '/api/workspace/devices');
  allow('GET', '/api/create/catalog');
  allow('GET', '/api/sources/:agent/create-models');
  allow('GET', '/api/sessions');
  allow('GET', '/api/sessions/:id');
  allow('GET', '/api/sessions/:id/quota-attribution');
  allow('POST', '/api/sessions/:id/approvals/inspect');
  allow('POST', '/api/sessions/:id/approvals/decision');
  allow('POST', '/api/sessions/:id/interrupt');
  allow('POST', '/api/sessions/:id/questions/answer');
  allow('POST', '/api/sessions/:id/messages');
  allow('GET', '/api/sessions/:id/queue');
  allow('DELETE', '/api/sessions/:id/queue/:queuedId');
  allow('POST', '/api/sessions/:id/queue/:queuedId/send-now');
  allow('POST', '/api/workspace/sessions');
  allow('GET', '/api/operations/:requestId');
  allow('GET', '/api/attention');

  function assertMatched(method: string, path: string | undefined) {
    if (!path || !templates.has(method.toUpperCase() + ':' + path))
      throw new PierError('forbidden', '此接口不在插件后台调用白名单内。', 403);
  }

  function assertAllowedRequestAsRoute(method: string, rawUrl: string): string {
    if (
      typeof rawUrl !== 'string' ||
      !rawUrl.startsWith('/api/') ||
      rawUrl.startsWith('//') ||
      /[\r\n\0\\#]/.test(rawUrl)
    ) {
      throw new PierError('forbidden', '此接口不在插件后台调用白名单内。', 403);
    }
    const rawPath = rawUrl.split('?', 1)[0];
    if (rawPath.includes('..') || rawPath.includes('//') || /%2f|%5c/i.test(rawPath)) {
      throw new PierError('forbidden', '此接口路径不合法或不在白名单内。', 403);
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, 'http://pier.local');
    } catch {
      throw new PierError('forbidden', '此接口不在插件后台调用白名单内。', 403);
    }
    if (parsed.origin !== 'http://pier.local') {
      throw new PierError('forbidden', '此接口不在插件后台调用白名单内。', 403);
    }
    const upperMethod = method.toUpperCase();
    const allowed = [...templates.values()].some(
      (rule) => rule.method === upperMethod && rule.pattern.test(parsed.pathname),
    );
    if (!allowed) {
      throw new PierError('forbidden', '此接口不在插件后台调用白名单内。', 403);
    }
    return parsed.pathname + parsed.search;
  }

  return { allow, assertMatched, target: assertAllowedRequestAsRoute };
}

function copySubject({ id, role, metadata }: PluginSubject): PluginSubject {
  return { id, role, ...(metadata !== undefined && { metadata: structuredClone(metadata) }) };
}

/**
 * Select scalar, non-empty inbound headers that may survive a captureSubject -> requestAs hop.
 * The allowlist is the policy's normalized webhook forward set (already lowercase and stripped of
 * sensitive/smuggling names); the forbidden-name check is a second boundary for custom policies.
 * Only string headers are accepted: duplicated/array headers are not forwarded to avoid ambiguous
 * routing values. CR/LF are rejected to prevent header injection.
 */
export function pickCapturedForwardHeaders(
  headers: Record<string, unknown> | undefined,
  allowlist: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers || allowlist.size === 0) return out;
  for (const name of allowlist) {
    if (isForbiddenWebhookForwardHeader(name)) continue;
    const value = headers[name];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || /[\r\n]/.test(trimmed)) continue;
    out[name] = trimmed;
  }
  return out;
}

export function createPluginRequests({
  app,
  journal,
  principals,
  shareGrants,
  pluginAuthenticated,
  assetScopedRequests,
  scopePrincipal,
  policy,
}: HookContext) {
  const requestAsRoutes = createRequestAsRoutes();
  // Normalize with the same helper as the auth webhook client so custom HubAuthPolicy
  // implementations passing mixed-case or unvalidated header names share one exact boundary.
  const forwardAllowlist = new Set(normalizeWebhookForwardHeaders(policy?.webhookForwardHeaders));
  // Non-enumerable carrier keyed by the captured subject reference. It is never serialized or
  // logged and dies with the subject; plugins that preserve the captureSubject reference keep
  // the routing context across requestAs.
  const subjectForwardHeaders = new WeakMap<PluginSubject, Record<string, string>>();
  const methods: Pick<PluginServerHost, 'captureSubject' | 'requestAs'> = {
    captureSubject(request) {
      if (
        !request ||
        typeof request !== 'object' ||
        shareGrants.has(request) ||
        pluginAuthenticated.has(request) ||
        assetScopedRequests.has(request)
      ) {
        return undefined;
      }
      const principal = principals.get(request);
      if (!principal) return undefined;
      const subject = copySubject(principal);
      const headers = (request as { headers?: Record<string, unknown> }).headers;
      const forwarded = pickCapturedForwardHeaders(headers, forwardAllowlist);
      if (Object.keys(forwarded).length > 0) subjectForwardHeaders.set(subject, forwarded);
      return subject;
    },
    async requestAs<T = unknown>(subject: PluginSubject, input: PluginRequestAsInput): Promise<T> {
      if (
        !subject ||
        typeof subject !== 'object' ||
        typeof subject.id !== 'string' ||
        !subject.id.trim() ||
        (subject.role !== 'admin' && subject.role !== 'user')
      ) {
        throw new PierError('invalid_request', '插件主体引用无效。', 400);
      }
      if (input.origin !== 'human' && input.origin !== 'automation') {
        throw new PierError('invalid_request', '插件请求来源标识无效。', 400);
      }
      const targetUrl = requestAsRoutes.target(input.method, input.url);
      const scope = scopePrincipal(copySubject(subject));
      try {
        const forwardedHeaders = subjectForwardHeaders.get(subject) ?? {};
        const res = await app.inject({
          method: input.method,
          url: targetUrl,
          ...(input.payload !== undefined && { payload: input.payload }),
          headers: {
            // Captured routing/trace headers are the lowest priority: internal auth and
            // security headers below always win and can never be overridden by caller input.
            ...forwardedHeaders,
            authorization: 'Bearer ' + journal.token,
            ...scope.headers,
            'x-pier-internal-origin': input.origin,
            ...(input.senderKind && { 'x-pier-internal-sender-kind': input.senderKind }),
            ...(input.senderLabel && { 'x-pier-internal-sender-label': input.senderLabel }),
            ...(input.senderPluginId && {
              'x-pier-internal-sender-plugin-id': input.senderPluginId,
            }),
          },
        });
        if (res.statusCode >= 400) {
          const failureMessage = `内部请求失败（HTTP ${res.statusCode}）`;
          let bodyError: { error?: { code?: string; message?: string } } | undefined;
          try {
            bodyError = res.json();
          } catch {
            throw new PierError('request_failed', failureMessage, res.statusCode);
          }
          throw new PierError(
            bodyError?.error?.code || 'request_failed',
            bodyError?.error?.message || failureMessage,
            res.statusCode,
          );
        }
        return res.json<T>();
      } finally {
        scope.cleanup();
      }
    },
  };
  return { methods, requestAsRoutes };
}
