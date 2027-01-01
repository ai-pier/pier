import type { FastifyInstance } from 'fastify';
import { PierError, replyImageLimits, type Agent } from '@ai-pier/core';
import {
  muteOrIsolateBodySchema,
  sendCaptainMessageBodySchema,
  startCaptainBodySchema,
  updateCaptainBodySchema,
  upsertPolicyBodySchema,
} from '../schemas.ts';
import { captainSelfHandoverBodySchema } from '../schemas-self-handover.ts';
import type { CaptainService } from '../service.ts';

export function registerCaptainInstanceRoutes(api: FastifyInstance, service: CaptainService): void {
  api.get('/plugins/captain/status', async (req) => service.getStatus(req));

  api.get('/plugins/captain/captains', async (req) => service.listCaptains(req));

  api.post<{ Body: unknown }>('/plugins/captain/captains/start', async (req) => {
    const parsed = startCaptainBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new PierError('invalid_request', '启动船长参数无效。', 400);
    }
    return service.captains.startCaptain(req, {
      ...parsed.data,
      ...(parsed.data.agent && { agent: parsed.data.agent as Agent }),
    });
  });

  api.post<{ Body: unknown }>('/plugins/captain/handover', async (req) => {
    const parsed = captainSelfHandoverBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `船长换代参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    return service.selfHandover.handoverFromHttp(req, undefined, parsed.data);
  });

  api.post<{ Params: { id: string }; Body: unknown }>(
    '/plugins/captain/captains/:id/handover',
    async (req) => {
      const parsed = captainSelfHandoverBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `船长换代参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      return service.selfHandover.handoverFromHttp(req, req.params.id, parsed.data);
    },
  );

  api.post<{ Params: { id: string }; Body: unknown }>(
    '/plugins/captain/captains/:id/messages',
    { bodyLimit: Math.ceil(replyImageLimits.totalBytes / 3) * 4 + 400_000 },
    async (req) => {
      const parsed = sendCaptainMessageBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new PierError('invalid_request', '发送船长消息参数无效。', 400);
      }
      return service.captains.sendMessage(req, req.params.id, parsed.data);
    },
  );

  api.patch<{ Params: { id: string }; Body: unknown }>(
    '/plugins/captain/captains/:id',
    async (req) => {
      const parsed = updateCaptainBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new PierError('invalid_request', '更新船长配置参数无效。', 400);
      }
      const captain = await service.captains.updateCaptain(req, req.params.id, parsed.data);
      return { captain };
    },
  );

  api.delete<{ Params: { id: string } }>('/plugins/captain/captains/:id', async (req) => {
    await service.captains.deleteCaptain(req, req.params.id);
    return { deleted: true };
  });

  api.post<{ Params: { id: string }; Body: unknown }>(
    '/plugins/captain/captains/:id/exclusions',
    async (req) => {
      const parsed = muteOrIsolateBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new PierError('invalid_request', '事项静音或隔离参数无效。', 400);
      }
      const captain = await service.captains.updateMatterExclusion(
        req,
        req.params.id,
        parsed.data.matterId,
        parsed.data.mode,
      );
      return { captain };
    },
  );

  api.get<{ Params: { id: string } }>('/plugins/captain/captains/:id/policies', async (req) => {
    const policies = await service.captains.listPolicies(req, req.params.id);
    return { policies };
  });

  api.put<{ Params: { id: string; key: string }; Body: unknown }>(
    '/plugins/captain/captains/:id/policies/:key',
    async (req) => {
      const parsed = upsertPolicyBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new PierError('invalid_request', '偏好记忆参数无效。', 400);
      }
      const policy = await service.captains.upsertPolicy(
        req,
        req.params.id,
        req.params.key,
        parsed.data.value,
      );
      return { policy };
    },
  );

  api.delete<{ Params: { id: string; key: string } }>(
    '/plugins/captain/captains/:id/policies/:key',
    async (req) => {
      const deleted = await service.captains.deletePolicy(req, req.params.id, req.params.key);
      return { deleted };
    },
  );
}
