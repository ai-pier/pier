import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import { z } from 'zod';
import type { WorkspaceRestartManager } from './workspace-restart.ts';

const emptyBody = z.undefined();

export function workspaceRestartRoutes(
  api: FastifyInstance,
  requireAdmin: (request: FastifyRequest) => void,
  restart: WorkspaceRestartManager,
) {
  api.post('/workspace/restart', async (request, reply) => {
    requireAdmin(request);
    const parsed = emptyBody.safeParse(request.body);
    if (Object.keys(request.query as object).length || !parsed.success)
      throw new PierError('invalid_request', '重启请求参数无效。', 400);

    const claim = await restart.claim();
    if (!claim.ok) throw new PierError(claim.code, claim.message, claim.status);

    reply.code(202);
    const payload = { restarting: true, expectedReturnSec: restart.expectedReturnSec };
    reply.send(payload);

    // The detached chain (daemon-restart.ts -> upgrade-guard.ts) must outlive
    // this response and process. Schedule after the reply is handed off.
    setImmediate(() => {
      void restart.runTrigger().catch((error: unknown) => {
        api.log.error(
          { error: error instanceof Error ? error.message : String(error) },
          'pier.workspace.restart_trigger_failed',
        );
      });
    });
    return reply;
  });
}
