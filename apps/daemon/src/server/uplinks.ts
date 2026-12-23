import { PierError, type HubUplinkSummary } from '@ai-pier/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { accessLinkPattern } from '../journal.ts';
import type { ServerContext } from '../server.ts';
import { uplinkPolicyPatchSchema } from '../uplink-policy.ts';

const pairCodeRegex = new RegExp(accessLinkPattern);

const pairUplinkBodySchema = z
  .object({
    origin: z.string().min(1).max(2048).optional(),
    code: z.string().regex(pairCodeRegex).optional(),
    token: z.string().min(1).max(4096).optional(),
    invitation: z.string().min(1).max(3000).optional(),
    pin: z.string().regex(pairCodeRegex).optional(),
    name: z.string().min(1).max(128).optional(),
    consoleUrl: z.string().min(1).max(2048).optional(),
    policy: uplinkPolicyPatchSchema.optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasInvitation = Boolean(data.invitation?.trim());
    const hasCode = Boolean(data.code?.trim());
    const hasToken = Boolean(data.token?.trim());
    const modes = Number(hasInvitation) + Number(hasCode) + Number(hasToken);
    if (modes !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '必须且仅能提供 invitation、code 或 token 之一。',
      });
    }
    if (!hasInvitation && !data.origin?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['origin'],
        message: '使用 code 或 token 配对时必须提供 origin。',
      });
    }
  });

const updateUplinkBodySchema = z
  .object({
    enabled: z.boolean().optional(),
    name: z.string().min(1).max(128).nullable().optional(),
    consoleUrl: z.string().min(1).max(2048).nullable().optional(),
    policy: uplinkPolicyPatchSchema.optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.enabled !== undefined ||
      data.name !== undefined ||
      data.consoleUrl !== undefined ||
      data.policy !== undefined,
    { message: '至少需要提供一个可更新字段。' },
  );

const uplinkIdParamSchema = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
};

export function registerUplinkRoutes(
  api: FastifyInstance,
  { uplinkManager, requireAdmin }: ServerContext,
): void {
  if (!uplinkManager) return;

  api.get('/devices/uplinks', async (req): Promise<HubUplinkSummary[]> => {
    requireAdmin(req);
    return uplinkManager.listSummaries();
  });

  api.post<{ Body: unknown }>(
    '/devices/uplinks/pair',
    { bodyLimit: 16_384 },
    async (req): Promise<HubUplinkSummary> => {
      requireAdmin(req);
      const parsed = pairUplinkBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          parsed.error.issues[0]?.message ?? '上行通道配对参数无效。',
          400,
        );
      }
      return uplinkManager.pair(parsed.data);
    },
  );

  api.patch<{ Params: { id: string }; Body: unknown }>(
    '/devices/uplinks/:id',
    {
      bodyLimit: 16_384,
      schema: { params: uplinkIdParamSchema },
    },
    async (req): Promise<HubUplinkSummary> => {
      requireAdmin(req);
      const parsed = updateUplinkBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          parsed.error.issues[0]?.message ?? '上行通道更新参数无效。',
          400,
        );
      }
      return uplinkManager.update(req.params.id, parsed.data);
    },
  );

  api.delete<{ Params: { id: string } }>(
    '/devices/uplinks/:id',
    { schema: { params: uplinkIdParamSchema } },
    async (req): Promise<{ ok: true }> => {
      requireAdmin(req);
      await uplinkManager.remove(req.params.id);
      return { ok: true };
    },
  );
}
