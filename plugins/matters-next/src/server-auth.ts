import type { FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { MattersStore } from './store.ts';

export type MattersRoute = {
  Params: { id: string; key: string };
  Querystring: Record<string, string>;
};

export function forbidden(): never {
  throw new PierError('forbidden', '无权以该身份执行此操作。', 403);
}

export function assertLocalCoordinator(session: { device?: { id: string; online?: boolean } }) {
  if (session.device) {
    throw new PierError(
      'invalid_supervisor',
      '暂不支持将远端设备会话设为事项主控，请使用本机会话担任主控（远端会话仍可作为执行子会话）。',
      409,
    );
  }
}

export async function assertLocalDeviceId(host: PierPluginServerHost, deviceId?: string) {
  if (!deviceId) return;
  const local = (await host.listDevices()).find((device) => device.local)?.id;
  if (deviceId !== local) {
    throw new PierError(
      'invalid_supervisor',
      '暂不支持在远端设备上创建事项主控，请使用本机会话担任主控（远端会话仍可作为执行子会话）。',
      409,
    );
  }
}

// Use the matched Fastify route, never the raw URL or a model-supplied identity.
export function authorizeRestrictedRequest(
  store: MattersStore,
  host: PierPluginServerHost,
  root: string,
  req: FastifyRequest,
) {
  const caller = host.getTrustedCallerSession?.(req);
  if (!caller) return;
  const { sessionId: self, requestId } = caller;
  const intake = store.intake(requestId);
  if (
    caller.restrictedPluginId !== 'matters-next' ||
    (intake?.sessionId && intake.sessionId !== self)
  )
    forbidden();
  if (intake?.undoneAt || intake?.lockedStandalone)
    throw new PierError('collaboration_revoked', '该对话已退出自动协作。', 403);
  if (caller.access === 'read' && req.method !== 'GET') forbidden();
  const path = req.method + ' ' + req.routeOptions.url?.slice(('/api' + root).length);
  const { id } = req.params as MattersRoute['Params'];
  const query = req.query as MattersRoute['Querystring'];
  const body = (req.body ?? {}) as Record<string, unknown>;
  for (const field of ['sessionId', 'callerSessionId', 'supervisorSessionId']) {
    for (const value of [body[field], query[field]]) {
      if (value !== undefined && value !== self) forbidden();
    }
  }
  const binding = self && store.getBinding(self);
  if (!binding || !self) {
    if (intake && (path === 'GET /intake/candidates' || path === 'POST /intake/route')) return;
    forbidden();
  }
  const { matterId, role } = binding;
  if (
    binding.contextMode !== 'collaborate' ||
    binding.workState !== 'active' ||
    store.requireMatter(matterId).status !== 'active'
  )
    forbidden();
  const lead = role === 'coordinator';
  switch (path) {
    case 'GET /context':
    case 'GET /sessions/:id/context':
    case 'GET /sessions/:id/role':
    case 'GET /matters/:id/context':
      if (
        query.includeDescendants === 'true' ||
        (id && id !== (path === 'GET /matters/:id/context' ? matterId : self))
      )
        forbidden();
      return;
    case 'GET /matters/:id/memory':
      if (id === matterId) return;
      break;
    case 'PATCH /sessions/:id/note':
      if (id !== self) forbidden();
      body.indexedBy = self;
      return;
    case 'POST /delegations/:id/escalate':
      if (store.forChild(self)?.id !== id) forbidden();
      body.callerSessionId = self;
      return;
    case 'PUT /matters/:id/memory/:key':
    case 'DELETE /matters/:id/memory/:key':
      if (!lead || id !== matterId) forbidden();
      body.updatedBy = self;
      return;
    case 'POST /dispatch':
    case 'POST /delegations':
      if (!lead || body.matterId !== matterId || body.deviceId) forbidden();
      if (path === 'POST /delegations') {
        const target =
          typeof body.childSessionId === 'string'
            ? store.getBinding(body.childSessionId)
            : undefined;
        if (
          !target ||
          target.matterId !== matterId ||
          target.contextMode !== 'collaborate' ||
          target.workState !== 'active'
        )
          forbidden();
      }
      body.supervisorSessionId = self;
      return;
    case 'POST /delegations/:id/review': {
      const delegation = store.getDelegation(id);
      if (!lead || delegation?.matterId !== matterId || delegation.supervisorSessionId !== self)
        forbidden();
      body.callerSessionId = self;
      return;
    }
  }
  forbidden();
}
