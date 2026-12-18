import { PierError } from '@ai-pier/core';
import type { FastifyInstance } from 'fastify';
import type { ServerContext } from '../server.ts';
import { FederatedService } from '../federated-service.ts';
import { params } from './schemas.ts';

export function registerQuotaAttributionRoutes(api: FastifyInstance, context: ServerContext): void {
  api.get<{ Params: { id: string } }>(
    '/sessions/:id/quota-attribution',
    { schema: { params } },
    async (req, reply) => {
      const id = req.params.id;
      const grant = context.shareGrants.get(req);
      const principal = context.principals.get(req);
      if (grant) {
        if (grant.sessionId !== id)
          throw new PierError(
            'session_access_denied',
            'Share does not authorize this session',
            403,
          );
      } else if (principal) await context.authorizePrincipalSession(principal, 'read', id, req);
      else
        throw new PierError(
          'session_access_denied',
          'Authenticated session metadata access is required',
          403,
        );
      const attribution =
        context.service instanceof FederatedService
          ? await context.service.quotaAttribution(id, context.quota)
          : await context.quota.attribution(id);
      reply.header('Cache-Control', 'private, no-store');
      if (!('quotaTarget' in attribution) || !attribution.quotaTarget) return attribution;
      const target = attribution.quotaTarget;
      const permitted =
        !grant &&
        (await context.authorizePluginResource('usage', req, 'read', {
          type: 'provider-quota',
          id: JSON.stringify([
            target.deviceId,
            target.sourceBindingId,
            target.owner.kind,
            target.owner.kind === 'runtime' ? target.owner.agent : target.owner.providerId,
            target.quotaScopeId,
            target.accountGeneration,
          ]),
          scopeKey: target.sourceBindingId,
          ownerId: (await context.hub?.store.get(target.deviceId))?.ownerId,
        }));
      if (permitted) return attribution;
      const { quotaTarget: _hiddenTarget, ...channel } = attribution;
      return channel;
    },
  );
}
