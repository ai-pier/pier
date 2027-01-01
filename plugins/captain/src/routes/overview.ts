import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import type { PluginSubject } from '@ai-pier/core/plugin';
import { captureRecoverableSubject, resolveOwnerId } from '../identity.ts';
import type { CaptainInstance } from '../model.ts';
import {
  captainMattersOverviewInputSchema,
  captainRoutesListInputSchema,
  captainRuntimeOverviewInputSchema,
  createEmptyMattersOverview,
  createEmptyRoutesOverview,
  createEmptyRuntimeOverview,
} from '../schemas-overview.ts';
import type { CaptainService } from '../service.ts';
import { CaptainOverviewService } from '../service-overview.ts';

function parseOptionalIntQuery(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new PierError('invalid_request', `查询参数 ${name} 必须为非负整数。`, 400);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) {
    throw new PierError('invalid_request', `查询参数 ${name} 超出整数范围。`, 400);
  }
  return num;
}

function parseOptionalBooleanQuery(raw: string | undefined, name: string): boolean | undefined {
  if (raw === undefined || raw === '') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') return true;
  if (normalized === '0' || normalized === 'false') return false;
  throw new PierError('invalid_request', `查询参数 ${name} 必须为布尔值。`, 400);
}

function parseStatesQuery(raw: string | string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const parts = (Array.isArray(raw) ? raw : [raw])
    .flatMap((entry) => entry.split(','))
    .map((entry) => entry.trim())
    .filter(Boolean);
  return parts.length ? [...new Set(parts)] : undefined;
}

async function resolveRestOverviewCaptain(
  service: CaptainService,
  req: unknown,
  captainId?: string,
): Promise<{ subject: PluginSubject; captain: CaptainInstance | null }> {
  const workspaceId = service.host.workspace().id;
  const ownerId = resolveOwnerId(service.host, req);
  const subject = captureRecoverableSubject(service.host, req);
  const [captains, pref] = await Promise.all([
    service.store.listCaptains({ workspaceId, ownerId }),
    service.store.getPreference(workspaceId, ownerId),
  ]);
  const byId = new Map(captains.map((c) => [c.id, c]));
  let captain: CaptainInstance | null = null;
  if (captainId) {
    const found = byId.get(captainId);
    if (!found) {
      throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
    }
    captain = found;
  } else {
    captain =
      (pref?.defaultCaptainId ? byId.get(pref.defaultCaptainId) : undefined) ?? captains[0] ?? null;
  }
  if (captain?.scopeCorrupted) {
    throw new PierError('captain_scope_corrupted', '船长作用域配置损坏，无法查询态势概览。', 409);
  }
  return { subject, captain };
}

export function registerCaptainOverviewRoutes(api: FastifyInstance, service: CaptainService): void {
  const overview = new CaptainOverviewService(service);

  api.get<{
    Querystring: {
      captainId?: string;
      parentMatterId?: string;
      status?: string;
      query?: string;
      includeMuted?: string;
      limit?: string;
      offset?: string;
    };
  }>('/plugins/captain/overview/matters', async (req) => {
    const parsed = captainMattersOverviewInputSchema.safeParse({
      ...(req.query.parentMatterId !== undefined &&
        req.query.parentMatterId !== '' && { parentMatterId: req.query.parentMatterId }),
      ...(req.query.status !== undefined &&
        req.query.status !== '' && { status: req.query.status }),
      ...(req.query.query !== undefined && { query: req.query.query }),
      ...(req.query.includeMuted !== undefined && {
        includeMuted: parseOptionalBooleanQuery(req.query.includeMuted, 'includeMuted'),
      }),
      ...(req.query.limit !== undefined && {
        limit: parseOptionalIntQuery(req.query.limit, 'limit'),
      }),
      ...(req.query.offset !== undefined && {
        offset: parseOptionalIntQuery(req.query.offset, 'offset'),
      }),
    });
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `matters 概览查询参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }

    const { captain, subject } = await resolveRestOverviewCaptain(
      service,
      req,
      req.query.captainId?.trim() || undefined,
    );
    if (!captain) {
      return createEmptyMattersOverview(parsed.data.limit, parsed.data.offset);
    }
    return overview.getMattersOverview({ captain, subject, request: req }, parsed.data);
  });

  api.get<{
    Querystring: {
      captainId?: string;
      states?: string | string[];
      deviceId?: string;
      matterId?: string;
      limit?: string;
    };
  }>('/plugins/captain/overview/runtime', async (req) => {
    const parsedStates = parseStatesQuery(req.query.states);
    const parsed = captainRuntimeOverviewInputSchema.safeParse({
      ...(parsedStates !== undefined && { states: parsedStates }),
      ...(req.query.deviceId !== undefined &&
        req.query.deviceId !== '' && { deviceId: req.query.deviceId }),
      ...(req.query.matterId !== undefined &&
        req.query.matterId !== '' && { matterId: req.query.matterId }),
      ...(req.query.limit !== undefined && {
        limit: parseOptionalIntQuery(req.query.limit, 'limit'),
      }),
    });
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `runtime 概览查询参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }

    const { captain, subject } = await resolveRestOverviewCaptain(
      service,
      req,
      req.query.captainId?.trim() || undefined,
    );
    if (!captain) {
      return createEmptyRuntimeOverview();
    }
    return overview.getRuntimeOverview({ captain, subject, request: req }, parsed.data);
  });

  api.get<{
    Querystring: {
      captainId?: string;
      state?: string;
      matterId?: string;
      limit?: string;
      offset?: string;
    };
  }>('/plugins/captain/overview/routes', async (req) => {
    const parsed = captainRoutesListInputSchema.safeParse({
      ...(req.query.state !== undefined && req.query.state !== '' && { state: req.query.state }),
      ...(req.query.matterId !== undefined &&
        req.query.matterId !== '' && { matterId: req.query.matterId }),
      ...(req.query.limit !== undefined && {
        limit: parseOptionalIntQuery(req.query.limit, 'limit'),
      }),
      ...(req.query.offset !== undefined && {
        offset: parseOptionalIntQuery(req.query.offset, 'offset'),
      }),
    });
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `routes 概览查询参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }

    const { captain, subject } = await resolveRestOverviewCaptain(
      service,
      req,
      req.query.captainId?.trim() || undefined,
    );
    if (!captain) {
      return createEmptyRoutesOverview(parsed.data.limit, parsed.data.offset);
    }
    return overview.listRoutesOverview({ captain, subject, request: req }, parsed.data);
  });
}
