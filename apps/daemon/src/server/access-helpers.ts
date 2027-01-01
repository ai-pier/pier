import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { PierError, type Detail } from '@ai-pier/core';
import { type ShareGrant } from '../journal.ts';
import { type HubSessionAction } from '../hub-policy.ts';
export async function passwordHash(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scryptCallback(
      password,
      salt,
      32,
      { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}
export async function hashNewPassword(password: string) {
  const salt = randomBytes(16).toString('base64url');
  const derived = await passwordHash(password, salt);
  return salt + ':' + derived.toString('base64url');
}
export async function verifyPasswordHash(password: string, verifier: string) {
  const [salt, encoded] = verifier.split(':');
  if (!salt || !encoded) return false;
  const actual = await passwordHash(password, salt);
  const expectedHash = Buffer.from(encoded, 'base64url');
  return actual.length === expectedHash.length && timingSafeEqual(actual, expectedHash);
}
const readOnlyShareRoutes = new Set([
  '/api/sessions/:id',
  '/api/sessions/:id/quota-attribution',
  '/api/sessions/:id/conversation',
  '/api/sessions/:id/history',
  '/api/sessions/:id/prompts',
  '/api/sessions/:id/tool-body',
  '/api/sessions/:id/live',
  '/api/sessions/:id/images/:key',
  '/api/sessions/:id/visualizations/:key',
]);
const readOnlySharePostRoutes = new Set(['/api/sessions/:id/wait']);
const replyShareGetRoutes = new Set([
  '/api/sessions/:id/models',
  '/api/sessions/:id/permission-modes',
]);
const replySharePostRoutes = new Set([
  '/api/sessions/:id/messages',
  '/api/sessions/:id/attachments',
  '/api/sessions/:id/interrupt',
]);

export function assertShareScope(
  grant: ShareGrant,
  method: string,
  route: string | undefined,
  paramsObj: Record<string, unknown> | undefined,
  queryObj: Record<string, unknown> | undefined,
) {
  const targetId = typeof paramsObj?.id === 'string' ? paramsObj.id : undefined;
  if (method === 'GET' && route === '/api/events') {
    if (queryObj?.session === grant.sessionId) return;
  } else if (method === 'GET' && route && readOnlyShareRoutes.has(route)) {
    if (targetId === grant.sessionId) return;
  } else if (method === 'POST' && route && readOnlySharePostRoutes.has(route)) {
    if (targetId === grant.sessionId) return;
  } else if (grant.mode === 'reply') {
    if (method === 'GET' && route === '/api/operations/:requestId') return;
    if (method === 'GET' && route && replyShareGetRoutes.has(route) && targetId === grant.sessionId)
      return;
    if (
      method === 'POST' &&
      route &&
      replySharePostRoutes.has(route) &&
      targetId === grant.sessionId
    )
      return;
  }
  throw new PierError('share_scope_denied', '当前分享权限仅限访问指定的单个会话。', 403);
}

const sessionReadRoutes = new Set([
  '/api/sessions/:id',
  '/api/sessions/:id/quota-attribution',
  '/api/sessions/:id/conversation',
  '/api/sessions/:id/history',
  '/api/sessions/:id/prompts',
  '/api/sessions/:id/tool-body',
  '/api/sessions/:id/live',
  '/api/sessions/:id/images/:key',
  '/api/sessions/:id/visualizations/:key',
  '/api/sessions/:id/artifact',
  '/api/sessions/:id/models',
  '/api/sessions/:id/permission-modes',
  '/api/sessions/:id/queue',
  '/api/sessions/:id/wait',
]);
const sessionReplyRoutes = new Set([
  '/api/sessions/:id/messages',
  '/api/sessions/:id/attachments',
  '/api/sessions/:id/queue/:queuedId',
  '/api/sessions/:id/queue/:queuedId/send-now',
  '/api/sessions/:id/interrupt',
  '/api/sessions/:id/approvals/inspect',
  '/api/sessions/:id/approvals/decision',
  '/api/sessions/:id/permission-mode',
  '/api/sessions/:id/questions/answer',
]);
const sessionManageRoutes = new Set([
  '/api/sessions/:id/shares',
  '/api/sessions/:id/shares/:shareId',
  '/api/sessions/:id/grants',
  '/api/sessions/:id/grants/:grantId',
]);

export function sessionActionForRoute(
  method: string,
  route: string | undefined,
  paramsObj: Record<string, unknown> | undefined,
  queryObj: Record<string, unknown> | undefined,
): { action: HubSessionAction; sessionId: string } | undefined {
  if (!route) return undefined;
  if (method === 'GET' && route === '/api/events' && typeof queryObj?.session === 'string') {
    return { action: 'read', sessionId: queryObj.session };
  }
  const sessionId = typeof paramsObj?.id === 'string' ? paramsObj.id : undefined;
  if (!sessionId) return undefined;
  if (method === 'PATCH' && route === '/api/sessions/:id') return { action: 'manage', sessionId };
  if (sessionReadRoutes.has(route)) return { action: 'read', sessionId };
  if (sessionReplyRoutes.has(route)) return { action: 'reply', sessionId };
  if (sessionManageRoutes.has(route)) return { action: 'manage', sessionId };
  return undefined;
}

export function sanitizeSharedDetail(detail: Detail, grant: ShareGrant): Detail {
  const projectName = detail.session.cwd.split(/[\\/]/).filter(Boolean).pop() ?? detail.session.cwd;
  const {
    customTitle: _omitCustomTitle,
    archived: _omitArchived,
    pierMcp: _omitMcp,
    device: _omitDevice,
    provider: _omitSessionProvider,
    ...session
  } = detail.session;
  const {
    provider: _omitProvider,
    pendingQuestions: _omitQuestions,
    steerableTurnId: _omitSteer,
    queueableTurnId: _omitQueue,
    queueable: _omitQueueable,
    queuedMessages: _omitQueued,
    ...restDetail
  } = detail;
  const baseDetail: Detail = {
    ...restDetail,
    session: { ...session, cwd: projectName },
    canReview: false,
    canFork: false,
    forkRequiresPrompt: false,
  };
  if (grant.mode === 'read-only') {
    return {
      ...baseDetail,
      access: {
        mode: 'read-only',
        reasonCode: 'share_read_only',
        reason: '当前为只读分享会话，仅可查看内容。',
      },
      canConfigureReply: false,
      acceptsImages: false,
      interruptibleTurnId: undefined,
    };
  }
  return baseDetail;
}
