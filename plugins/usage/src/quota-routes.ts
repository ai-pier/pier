import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError, type SessionQuotaAttribution } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { QuotaFederation } from './quota-federation.ts';
import {
  quotaAttributionSchema,
  quotaRefreshParamsSchema,
  quotaTargetKey,
  type QuotaSessionResponse,
} from './quota-model.ts';
import { QuotaStore, type QuotaMirrorStore } from './quota-store.ts';
import { PostgresQuotaStore } from './quota-store-postgres.ts';

export function hideQuotaTarget(attribution: SessionQuotaAttribution): SessionQuotaAttribution {
  if (attribution.channel === 'native' || attribution.channel === 'provider') {
    const { quotaTarget: _, ...safe } = attribution;
    return safe;
  }
  return attribution;
}
export async function registerQuotaRoutes(host: PierPluginServerHost): Promise<{
  federation: QuotaFederation;
  close(): Promise<void>;
}> {
  let store: QuotaMirrorStore;
  if (host.database) {
    const postgres = new PostgresQuotaStore(host.database);
    await postgres.init();
    store = postgres;
  } else store = new QuotaStore(host.stateDir);
  const federation = new QuotaFederation(host, store);
  host.registerQuotaOverviewProvider?.(async (request, deviceId) => {
    const overview = await federation.list(request, deviceId);
    return overview.devices.map((device) => ({
      deviceId: device.deviceId,
      status: device.status,
      views: device.views,
    }));
  });

  async function session(
    request: FastifyRequest,
    sessionId: string,
    refresh: boolean,
  ): Promise<QuotaSessionResponse> {
    if (!(await host.authorizeSession(request, 'read', sessionId)))
      throw new PierError('forbidden', 'Session channel is hidden', 403);
    const subject = host.captureSubject(request);
    if (!subject || !host.getRequestPrincipal(request))
      throw new PierError('quota_hidden', 'Account quota is hidden for this caller', 403);
    const raw = await host.requestAs<unknown>(subject, {
      origin: 'human',
      method: 'GET',
      url: '/api/sessions/' + encodeURIComponent(sessionId) + '/quota-attribution',
    });
    const parsed = quotaAttributionSchema.safeParse(raw);
    if (!parsed.success || parsed.data.sessionId !== sessionId)
      throw new PierError('quota_protocol_error', 'Invalid session quota attribution', 502);
    const attribution: SessionQuotaAttribution = parsed.data;
    const target =
      attribution.channel === 'provider' ||
      (attribution.channel === 'native' && attribution.nativeMode === 'subscription')
        ? attribution.quotaTarget
        : undefined;
    const safeAttribution = hideQuotaTarget(attribution);
    if (!target) {
      const hidden =
        (attribution.channel === 'provider' ||
          (attribution.channel === 'native' && attribution.nativeMode === 'subscription')) &&
        !(await federation.canReadSource(
          request,
          attribution.deviceId,
          attribution.sourceBindingId,
        ));
      return {
        version: 1,
        attribution: safeAttribution,
        quotaVisibility: hidden ? 'hidden' : 'unavailable',
        canRefresh: false,
      };
    }
    try {
      const params = {
        version: 1 as const,
        deviceId: target.deviceId,
        sourceBindingId: target.sourceBindingId,
        owner: target.owner,
      };
      const baseline = await federation.read(request, params);
      if (quotaTargetKey(baseline.target) !== quotaTargetKey(target))
        return {
          version: 1,
          attribution: safeAttribution,
          quotaVisibility: 'unavailable',
          canRefresh: false,
        };
      const view = refresh ? await federation.refresh(request, params) : baseline;
      if (quotaTargetKey(view.target) !== quotaTargetKey(target))
        throw new PierError('quota_protocol_error', 'Session account generation changed', 409);
      return {
        version: 1,
        attribution,
        quotaVisibility: 'visible',
        view,
        canRefresh: await federation.canRefresh(request, target),
      };
    } catch (error) {
      if (error instanceof PierError && error.code === 'quota_hidden')
        return {
          version: 1,
          attribution: safeAttribution,
          quotaVisibility: 'hidden',
          canRefresh: false,
        };
      if (
        error instanceof PierError &&
        ['quota_unsupported', 'source_unavailable'].includes(error.code)
      )
        return {
          version: 1,
          attribution: safeAttribution,
          quotaVisibility: 'unavailable',
          canRefresh: false,
        };
      throw error;
    }
  }
  host.registerRoutes(
    (apiInstance) => {
      const api = apiInstance as FastifyInstance;
      api.get<{ Querystring: { deviceId?: string } }>(
        '/plugins/usage/quota',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: { deviceId: { type: 'string', minLength: 1, maxLength: 160 } },
            },
          },
        },
        (request) => federation.list(request, request.query.deviceId),
      );
      api.post('/plugins/usage/quota/refresh', { bodyLimit: 4096 }, async (request) => {
        const params = quotaRefreshParamsSchema.safeParse(request.body);
        if (!params.success)
          throw new PierError('invalid_request', 'Invalid quota refresh target', 400);
        return federation.refresh(request, params.data);
      });
      const sessionParams = {
        type: 'object',
        required: ['sessionId'],
        additionalProperties: false,
        properties: { sessionId: { type: 'string', minLength: 1, maxLength: 512 } },
      };
      api.get<{ Params: { sessionId: string } }>(
        '/plugins/usage/sessions/:sessionId/quota',
        { schema: { params: sessionParams } },
        (request) => session(request, request.params.sessionId, false),
      );
      api.post<{ Params: { sessionId: string } }>(
        '/plugins/usage/sessions/:sessionId/quota/refresh',
        {
          bodyLimit: 4096,
          schema: {
            params: sessionParams,
            body: { type: 'object', additionalProperties: false, maxProperties: 0 },
          },
        },
        (request) => session(request, request.params.sessionId, true),
      );
    },
    { allowUserPrincipals: true },
  );
  return {
    federation,
    async close() {
      await store.close();
    },
  };
}
