import type { FastifyInstance } from 'fastify';
import type { ServerContext } from '../server.ts';

// Admin-only startup diagnostics. Runtime load failures are stable process
// facts with the stage, cause and remediation hint needed by `pier doctor`.
export function registerDoctorRoutes(api: FastifyInstance, context: ServerContext) {
  api.get('/doctor', async (req) => {
    context.requireAdmin(req);
    return {
      runtimeFailures: context.runtimeFailures ?? [],
    };
  });
}
