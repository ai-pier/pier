import type { FastifyInstance } from 'fastify';
import type { Grouping } from './grouping.ts';
import type { ProgressReviews } from './progress-verification.ts';
import type { MatterRouteContext } from './routes/context.ts';
import { registerBootstrapRoute } from './routes/bootstrap.ts';
import { registerDelegationRoutes } from './routes/delegations.ts';
import { registerDirectoryRoutes } from './routes/directory.ts';
import { registerDispatchRoute } from './routes/dispatch.ts';
import { registerGlobalMemoryRoutes } from './routes/global-memory.ts';
import { registerGroupingRoutes } from './routes/grouping.ts';
import { registerHandoverRoute } from './routes/handover.ts';
import { registerMatterRoutes } from './routes/matters.ts';
import { registerNativeGroupsRoutes } from './routes/native-groups.ts';
import { registerResolveRoute } from './routes/resolve.ts';
import { registerRoutingEvidenceRoute } from './routes/routing-evidence.ts';
import { registerSessionRoutes } from './routes/sessions.ts';
import { registerSettingsRoutes } from './routes/settings.ts';

export function registerAllMatterRoutes(
  api: FastifyInstance,
  context: MatterRouteContext,
  grouping: Grouping,
  progressReviews: ProgressReviews,
  worktreeBase?: string,
): void {
  registerGroupingRoutes(api, context, grouping);
  registerSettingsRoutes(api, context);
  registerMatterRoutes(api, context);
  registerRoutingEvidenceRoute(api, context);
  registerBootstrapRoute(api, context, worktreeBase);
  registerSessionRoutes(api, context);
  registerDelegationRoutes(api, context);
  registerDispatchRoute(api, context, worktreeBase);
  registerHandoverRoute(api, context, progressReviews);
  registerResolveRoute(api, context);
  registerNativeGroupsRoutes(api, context);
  registerDirectoryRoutes(api, context);
  registerGlobalMemoryRoutes(api, context);
}
