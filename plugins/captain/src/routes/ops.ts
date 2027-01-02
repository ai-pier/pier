import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import { captureRecoverableSubject, resolveOwnerId } from '../identity.ts';
import type { CaptainInstance } from '../model.ts';
import {
  captainMatterOpsRestBodySchema,
  captainOpsMuteRestBodySchema,
  captainOpsMuteSessionRestBodySchema,
  captainOpsPolicyAddRestBodySchema,
  captainOpsPolicyDeleteBodySchema,
  captainOpsStandaloneWatchRestBodySchema,
  captainSessionDiagnoseInputSchema,
  type CaptainMatterOpsInput,
  type CaptainOpsCallerContext,
} from '../schemas-ops.ts';
import type { CaptainService } from '../service.ts';
import {
  diagnoseCaptainSession,
  executeCaptainMatterOps,
  manageCaptainPolicies,
} from '../service-ops.ts';

async function resolveCaptainForHttpRequest(
  service: CaptainService,
  req: unknown,
  captainId?: string,
): Promise<CaptainOpsCallerContext> {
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
  if (!captain) throw new PierError('captain_not_found', '未找到可用的船长实例。', 404);
  if (captain.scopeCorrupted) {
    throw new PierError('captain_scope_corrupted', '船长作用域配置损坏，已拒绝操作。', 409);
  }
  return { captain, subject, req };
}

function parseOptionalTurnsQuery(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new PierError('invalid_request', 'turns 参数必须为 1 到 20 的整数。', 400);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > 20) {
    throw new PierError('invalid_request', 'turns 参数必须为 1 到 20 的整数。', 400);
  }
  return value;
}

function parseOptionalBooleanQuery(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new PierError('invalid_request', '布尔查询参数无效。', 400);
}

export function registerCaptainOpsRoutes(api: FastifyInstance, service: CaptainService): void {
  api.get<{
    Params: { sessionId: string };
    Querystring: { captainId?: string; turns?: string };
  }>('/plugins/captain/ops/diagnose/:sessionId', async (req) => {
    const turns = parseOptionalTurnsQuery(req.query.turns);
    const parsed = captainSessionDiagnoseInputSchema.safeParse({
      sessionId: req.params.sessionId,
      ...(turns !== undefined && { turns }),
    });
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `诊断参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    const caller = await resolveCaptainForHttpRequest(service, req, req.query.captainId);
    return diagnoseCaptainSession(service, caller, parsed.data);
  });

  api.post<{ Body: unknown }>('/plugins/captain/ops/matter', async (req) => {
    const parsed = captainMatterOpsRestBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `事项运维操作参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    const { captainId, ...opsInput } = parsed.data;
    const caller = await resolveCaptainForHttpRequest(service, req, captainId);
    return executeCaptainMatterOps(service, caller, opsInput as CaptainMatterOpsInput);
  });

  api.get<{
    Querystring: { captainId?: string; matterId?: string; includeGlobal?: string };
  }>('/plugins/captain/ops/policies', async (req) => {
    const includeGlobal = parseOptionalBooleanQuery(req.query.includeGlobal);
    const caller = await resolveCaptainForHttpRequest(service, req, req.query.captainId);
    return manageCaptainPolicies(service, caller, {
      action: 'list',
      ...(req.query.matterId?.trim() && { matterId: req.query.matterId.trim() }),
      ...(includeGlobal !== undefined && { includeGlobal }),
    });
  });

  api.post<{ Body: unknown }>('/plugins/captain/ops/policies', async (req) => {
    const parsed = captainOpsPolicyAddRestBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `新增分诊策略参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    const caller = await resolveCaptainForHttpRequest(service, req, parsed.data.captainId);
    return manageCaptainPolicies(service, caller, {
      action: 'add',
      patternKind: parsed.data.patternKind,
      patternValue: parsed.data.patternValue,
      policyAction: parsed.data.action,
      scope: parsed.data.scope,
      ...(parsed.data.matterId && { matterId: parsed.data.matterId }),
      ...(parsed.data.note && { note: parsed.data.note }),
    });
  });

  api.delete<{
    Querystring: { policyId?: string; captainId?: string };
    Body: unknown;
  }>('/plugins/captain/ops/policies', async (req) => {
    const rawPolicyId =
      req.query.policyId?.trim() ||
      (req.body && typeof req.body === 'object' && 'policyId' in req.body
        ? String((req.body as { policyId?: unknown }).policyId ?? '').trim()
        : '');
    const rawCaptainId =
      req.query.captainId?.trim() ||
      (req.body && typeof req.body === 'object' && 'captainId' in req.body
        ? String((req.body as { captainId?: unknown }).captainId ?? '').trim()
        : undefined);
    const parsed = captainOpsPolicyDeleteBodySchema.safeParse({
      policyId: rawPolicyId,
      ...(rawCaptainId && { captainId: rawCaptainId }),
    });
    if (!parsed.success) {
      throw new PierError('invalid_request', '删除分诊策略必须提供有效的 policyId。', 400);
    }
    const caller = await resolveCaptainForHttpRequest(service, req, parsed.data.captainId);
    return manageCaptainPolicies(service, caller, {
      action: 'remove',
      policyId: parsed.data.policyId,
    });
  });

  api.delete<{
    Params: { policyId: string };
    Querystring: { captainId?: string };
  }>('/plugins/captain/ops/policies/:policyId', async (req) => {
    const parsed = captainOpsPolicyDeleteBodySchema.safeParse({
      policyId: req.params.policyId,
      ...(req.query.captainId?.trim() && { captainId: req.query.captainId.trim() }),
    });
    if (!parsed.success) {
      throw new PierError('invalid_request', '删除分诊策略必须提供有效的 policyId。', 400);
    }
    const caller = await resolveCaptainForHttpRequest(service, req, parsed.data.captainId);
    return manageCaptainPolicies(service, caller, {
      action: 'remove',
      policyId: parsed.data.policyId,
    });
  });

  api.post<{ Body: unknown }>('/plugins/captain/ops/mute', async (req) => {
    const parsed = captainOpsMuteRestBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `静音参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    const caller = await resolveCaptainForHttpRequest(service, req, parsed.data.captainId);
    return manageCaptainPolicies(service, caller, {
      action: parsed.data.mode,
      matterId: parsed.data.matterId,
    });
  });

  api.post<{ Body: unknown }>('/plugins/captain/ops/standalone-watch', async (req) => {
    const parsed = captainOpsStandaloneWatchRestBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `独立会话代理开关参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    const caller = await resolveCaptainForHttpRequest(service, req, parsed.data.captainId);
    return manageCaptainPolicies(service, caller, {
      action: 'set_standalone_watch',
      enabled: parsed.data.enabled,
    });
  });

  api.post<{ Body: unknown }>('/plugins/captain/ops/mute-session', async (req) => {
    const parsed = captainOpsMuteSessionRestBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `独立会话静音参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    const caller = await resolveCaptainForHttpRequest(service, req, parsed.data.captainId);
    return manageCaptainPolicies(service, caller, {
      action: parsed.data.mode === 'mute' ? 'mute_session' : 'unmute_session',
      sessionId: parsed.data.sessionId,
    });
  });
}
