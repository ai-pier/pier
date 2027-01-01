import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import type { CaptainService } from '../service.ts';
import { registerCaptainBootstrapRoutes } from './bootstrap.ts';
import { registerCaptainInstanceRoutes } from './captains.ts';
import { registerCaptainContextRoutes } from './context.ts';
import { registerCaptainInboxRoutes } from './inbox.ts';
import { registerCaptainOpsRoutes } from './ops.ts';
import { registerCaptainOverviewRoutes } from './overview.ts';
import { registerCaptainProjectionRoutes } from './projection.ts';
import { registerCaptainRoutingRoutes } from './routing.ts';

export function registerCaptainRoutes(api: FastifyInstance, service: CaptainService): void {
  api.addHook('onRequest', async (req) => {
    if (service.host.getTrustedCallerSession?.(req) || !service.host.getRequestPrincipal(req)) {
      throw new PierError(
        'forbidden',
        '此接口仅允许已认证用户主体访问，禁止受限会话凭据调用。',
        403,
      );
    }
  });
  registerCaptainBootstrapRoutes(api, service);
  registerCaptainInstanceRoutes(api, service);
  registerCaptainRoutingRoutes(api, service);
  registerCaptainInboxRoutes(api, service);
  registerCaptainOverviewRoutes(api, service);
  registerCaptainOpsRoutes(api, service);
  registerCaptainContextRoutes(api, service);
  registerCaptainProjectionRoutes(api, service);
}
