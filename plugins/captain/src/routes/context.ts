import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import { captureRecoverableSubject, resolveOwnerId } from '../identity.ts';
import type { CaptainInstance } from '../model.ts';
import {
  CAPTAIN_SESSION_TAIL_MAX_TURNS,
  captainDelegationGetInputSchema,
  captainMatterMemoriesListInputSchema,
  captainMatterMemoryGetInputSchema,
  captainSessionTailInputSchema,
} from '../schemas-context.ts';
import type { CaptainService } from '../service.ts';
import {
  getCaptainDelegation,
  getCaptainMatterMemory,
  getCaptainSessionTail,
  listCaptainMatterMemories,
  type CaptainContextCallerContext,
} from '../service-context.ts';

async function resolveCaptainForContextRequest(
  service: CaptainService,
  req: unknown,
  captainId?: string,
): Promise<CaptainContextCallerContext> {
  const workspaceId = service.host.workspace().id;
  const ownerId = resolveOwnerId(service.host, req);
  const subject = captureRecoverableSubject(service.host, req);
  const captains = await service.store.listCaptains({ workspaceId, ownerId });
  const pref = captainId ? undefined : await service.store.getPreference(workspaceId, ownerId);
  const captain: CaptainInstance | undefined = captainId
    ? captains.find((c) => c.id === captainId)
    : ((pref?.defaultCaptainId
        ? captains.find((c) => c.id === pref.defaultCaptainId)
        : undefined) ?? captains[0]);
  if (!captain) {
    throw new PierError('captain_not_found', '未找到可用的船长实例。', 404);
  }
  if (captain.scopeCorrupted) {
    throw new PierError('captain_scope_corrupted', '船长作用域配置损坏，已拒绝读取。', 409);
  }
  return { captain, subject, req };
}

function parseOptionalBooleanQuery(raw: string | undefined, name: string): boolean | undefined {
  if (raw === undefined || raw === '') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new PierError('invalid_request', `查询参数 ${name} 必须为布尔值。`, 400);
}

function parseOptionalTailTurnsQuery(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new PierError(
      'invalid_request',
      `turns 参数必须为 1 到 ${CAPTAIN_SESSION_TAIL_MAX_TURNS} 的整数。`,
      400,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > CAPTAIN_SESSION_TAIL_MAX_TURNS) {
    throw new PierError(
      'invalid_request',
      `turns 参数必须为 1 到 ${CAPTAIN_SESSION_TAIL_MAX_TURNS} 的整数。`,
      400,
    );
  }
  return value;
}

export function registerCaptainContextRoutes(api: FastifyInstance, service: CaptainService): void {
  api.get<{
    Params: { matterId: string };
    Querystring: { captainId?: string; includeInherited?: string };
  }>('/plugins/captain/context/matters/:matterId/memories', async (req) => {
    const includeInherited = parseOptionalBooleanQuery(
      req.query.includeInherited,
      'includeInherited',
    );
    const parsed = captainMatterMemoriesListInputSchema.safeParse({
      matterId: req.params.matterId,
      ...(includeInherited !== undefined && { includeInherited }),
    });
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `记忆目录查询参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    const caller = await resolveCaptainForContextRequest(
      service,
      req,
      req.query.captainId?.trim() || undefined,
    );
    return listCaptainMatterMemories(service, caller, parsed.data);
  });

  api.get<{
    Params: { matterId: string; key: string };
    Querystring: { captainId?: string; includeInherited?: string };
  }>('/plugins/captain/context/matters/:matterId/memories/:key', async (req) => {
    const includeInherited = parseOptionalBooleanQuery(
      req.query.includeInherited,
      'includeInherited',
    );
    const parsed = captainMatterMemoryGetInputSchema.safeParse({
      matterId: req.params.matterId,
      key: req.params.key,
      ...(includeInherited !== undefined && { includeInherited }),
    });
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `记忆正文查询参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    const caller = await resolveCaptainForContextRequest(
      service,
      req,
      req.query.captainId?.trim() || undefined,
    );
    return getCaptainMatterMemory(service, caller, parsed.data);
  });

  api.get<{
    Params: { delegationId: string };
    Querystring: { captainId?: string };
  }>('/plugins/captain/context/delegations/:delegationId', async (req) => {
    const parsed = captainDelegationGetInputSchema.safeParse({
      delegationId: req.params.delegationId,
    });
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `委托详情查询参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    const caller = await resolveCaptainForContextRequest(
      service,
      req,
      req.query.captainId?.trim() || undefined,
    );
    return getCaptainDelegation(service, caller, parsed.data);
  });

  api.get<{
    Params: { sessionId: string };
    Querystring: { captainId?: string; turns?: string };
  }>('/plugins/captain/context/sessions/:sessionId/tail', async (req) => {
    const turns = parseOptionalTailTurnsQuery(req.query.turns);
    const parsed = captainSessionTailInputSchema.safeParse({
      sessionId: req.params.sessionId,
      ...(turns !== undefined && { turns }),
    });
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `会话尾部查询参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    const caller = await resolveCaptainForContextRequest(
      service,
      req,
      req.query.captainId?.trim() || undefined,
    );
    return getCaptainSessionTail(service, caller, parsed.data);
  });
}
