import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import { routingAgentToolInputs } from '../routing/agent-tools.ts';
import type { ServerContext } from '../server.ts';

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new PierError(
      'invalid_request',
      first?.message ? `路由请求参数无效：${first.message}` : '路由请求参数无效。',
      400,
    );
  }
  return parsed.data;
}

export function registerRoutingRoutes(
  api: FastifyInstance,
  { routingService, principals, shareGrants }: ServerContext,
) {
  function assertAuthenticated(req: object): void {
    if (shareGrants.has(req)) {
      throw new PierError('share_scope_denied', '外部分享凭证无权访问路由接口。', 403);
    }
    if (!principals.has(req)) {
      throw new PierError('forbidden', '此接口仅限已认证用户访问。', 403);
    }
  }

  api.post('/routing/recommend', { bodyLimit: 16 * 1024 }, async (req) => {
    assertAuthenticated(req);
    const data = parseBody(routingAgentToolInputs.route_recommend, req.body ?? {});
    return routingService.recommend(req, {
      operation: data.operation,
      role: data.role,
      risk: data.risk,
      needs: data.needs,
      budget: data.budget,
      explicit: data.explicit,
      target: data.target,
      scope: data.scope,
      scopeId: data.scopeId,
      allowedTrustDomains: data.allowedTrustDomains,
    });
  });

  api.get('/routing/preferences', async (req) => {
    assertAuthenticated(req);
    const query = parseBody(routingAgentToolInputs.route_preference_list, req.query ?? {});
    return routingService.listPreferences(req, {
      scope: query.scope,
      scopeId: query.scopeId,
      action: query.action,
      role: query.role,
    });
  });

  api.post('/routing/preferences', { bodyLimit: 16 * 1024 }, async (req) => {
    assertAuthenticated(req);
    const data = parseBody(routingAgentToolInputs.route_preference_set, req.body ?? {});
    return routingService.setPreference(req, {
      id: data.id,
      scope: data.scope,
      scopeId: data.scopeId,
      action: data.action,
      role: data.role,
      agent: data.agent,
      provider: data.provider,
      model: data.model,
      effort: data.effort,
      note: data.note,
    });
  });

  api.delete<{ Params: { id: string } }>('/routing/preferences/:id', async (req) => {
    assertAuthenticated(req);
    const id = req.params.id?.trim();
    if (!id || id.length > 128) {
      throw new PierError('invalid_request', '规则 ID 无效。', 400);
    }
    return routingService.deletePreference(req, id);
  });

  api.post('/routing/preferences/reset', { bodyLimit: 4 * 1024 }, async (req) => {
    assertAuthenticated(req);
    const data = parseBody(routingAgentToolInputs.route_preference_reset, req.body ?? {});
    return routingService.resetPreferences(req, {
      scope: data.scope,
      scopeId: data.scopeId,
    });
  });

  api.get('/routing/policy', async (req) => {
    assertAuthenticated(req);
    return routingService.getPolicyStatus();
  });
}
