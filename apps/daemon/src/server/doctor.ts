import type { FastifyInstance } from 'fastify';
import type { ServerContext } from '../server.ts';
import { registerDiagnosticBundleRoutes } from './diagnostic-bundle-routes.ts';

// Admin-only startup diagnostics + authenticated redacted diagnostic bundle export.
export function registerDoctorRoutes(api: FastifyInstance, context: ServerContext) {
  api.get('/doctor', async (req) => {
    context.requireAdmin(req);
    return {
      runtimeFailures: context.collectRuntimeFailures(),
    };
  });
  registerDiagnosticBundleRoutes(api, context);
}
