import { PierError, type ShareMode } from '@ai-pier/core';
import {
  params,
  sessionShareParams,
  sharePasswordSchema,
  createShareSchema,
  sessionGrantParams,
  createGrantSchema,
} from './schemas.ts';
import { hashNewPassword } from './access-helpers.ts';
import type { FastifyInstance } from 'fastify';
import type { ServerContext } from '../server.ts';
export function registerShareRoutes(
  api: FastifyInstance,
  { journal, verifyShareableSession }: ServerContext,
) {
  api.get<{ Params: { id: string } }>(
    '/sessions/:id/grants',
    { schema: { params } },
    async (req) => {
      await verifyShareableSession(req.params.id);
      return journal.listSessionGrants(req.params.id);
    },
  );
  api.post<{
    Params: { id: string };
    Body: { mode?: ShareMode; ttlSeconds?: number; subject?: string };
  }>(
    '/sessions/:id/grants',
    {
      bodyLimit: 4096,
      schema: { params, body: createGrantSchema },
    },
    async (req) => {
      await verifyShareableSession(req.params.id);
      const mode: ShareMode = req.body?.mode ?? 'read-only';
      return journal.issueSessionGrant(req.params.id, mode, {
        ttlSeconds: req.body?.ttlSeconds,
        subject: req.body?.subject,
      });
    },
  );
  api.delete<{ Params: { id: string; grantId: string } }>(
    '/sessions/:id/grants/:grantId',
    { schema: { params: sessionGrantParams } },
    async (req) => {
      if (!(await journal.revokeSessionGrant(req.params.id, req.params.grantId)))
        throw new PierError('grant_not_found', '该会话授权凭证不存在。', 404);
      return { ok: true };
    },
  );
  api.get<{ Params: { id: string } }>(
    '/sessions/:id/shares',
    { schema: { params } },
    async (req) => {
      await verifyShareableSession(req.params.id);
      return journal.listSessionShares(req.params.id);
    },
  );
  api.post<{
    Params: { id: string };
    Body: { password: string; mode?: ShareMode; ttlHours?: number | null };
  }>(
    '/sessions/:id/shares',
    {
      bodyLimit: 8192,
      schema: { params, body: createShareSchema },
    },
    async (req) => {
      await verifyShareableSession(req.params.id);
      const mode: ShareMode = req.body.mode ?? 'read-only';
      const verifier = await hashNewPassword(req.body.password);
      const expiresAtMs =
        req.body.ttlHours != null ? Date.now() + Math.round(req.body.ttlHours * 3600 * 1000) : null;
      return journal.createSessionShare(req.params.id, mode, verifier, expiresAtMs);
    },
  );
  api.patch<{ Params: { id: string; shareId: string }; Body: { password: string } }>(
    '/sessions/:id/shares/:shareId',
    {
      bodyLimit: 8192,
      schema: { params: sessionShareParams, body: sharePasswordSchema },
    },
    async (req) => {
      await verifyShareableSession(req.params.id);
      const verifier = await hashNewPassword(req.body.password);
      if (!(await journal.updateSessionSharePassword(req.params.id, req.params.shareId, verifier)))
        throw new PierError('share_not_found', '该分享链接不存在或已过期。', 404);
      return { ok: true };
    },
  );
  api.delete<{ Params: { id: string; shareId: string } }>(
    '/sessions/:id/shares/:shareId',
    { schema: { params: sessionShareParams } },
    async (req) => {
      if (!(await journal.revokeSessionShare(req.params.id, req.params.shareId)))
        throw new PierError('share_not_found', '该分享链接不存在。', 404);
      return { ok: true };
    },
  );
}
