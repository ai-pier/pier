import type { FastifyInstance } from 'fastify';
import type { CaptainService } from '../service.ts';
import { registerCaptainBootstrapRoutes } from './bootstrap.ts';
import { registerCaptainInstanceRoutes } from './captains.ts';
import { registerCaptainInboxRoutes } from './inbox.ts';
import { registerCaptainProjectionRoutes } from './projection.ts';
import { registerCaptainRoutingRoutes } from './routing.ts';

export function registerCaptainRoutes(api: FastifyInstance, service: CaptainService): void {
  registerCaptainBootstrapRoutes(api, service);
  registerCaptainInstanceRoutes(api, service);
  registerCaptainRoutingRoutes(api, service);
  registerCaptainInboxRoutes(api, service);
  registerCaptainProjectionRoutes(api, service);
}
