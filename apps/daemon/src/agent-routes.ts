import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  PierError,
  agentIdPattern,
  type Agent,
  type Detail,
  type Session,
  type SessionList,
} from '@ai-pier/core';
import {
  collaborationFilters,
  conversationLimits,
  selectConversation,
  selectSessionPage,
  type CollaborationFilter,
  type SessionMatchPosition,
  type WorkspaceDeviceSummary,
} from '@ai-pier/core/agent-view';
import type { PierService } from '@ai-pier/core/service';
import type { EventStoreInput } from './storage/event-types.ts';
import { asEventStorage } from './storage/sqlite.ts';
import type { SessionDirectory } from './session-directory.ts';
import type { MaybePromise } from './storage/types.ts';

// Query strings stay strings because the API disables implicit coercion.
function count(input: string | undefined, defaultValue: number, maximum: number) {
  if (input === undefined) return defaultValue;
  const value = Number(input);
  if (!/^[1-9]\d*$/.test(input) || !Number.isSafeInteger(value) || value > maximum)
    throw new PierError('invalid_request', '数量必须是 1 到 ' + maximum + ' 的整数', 400);
  return value;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
type Device = Omit<WorkspaceDeviceSummary, 'sessionCount'>;
function decodeCursor(cursor: string, scope: string): SessionMatchPosition {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      value.scope === scope &&
      Number.isInteger(value.rank) &&
      value.rank >= 0 &&
      value.rank <= 5 &&
      typeof value.id === 'string' &&
      value.id.length <= 150 &&
      typeof value.updatedAt === 'string' &&
      value.updatedAt.length <= 40
    )
      return { rank: value.rank, id: value.id, updatedAt: value.updatedAt };
  } catch {
    /* Invalid encoding uses the same public error as a mismatched query. */
  }
  throw new PierError('invalid_search_cursor', '分页游标不属于当前设备、来源或检索条件。', 400);
}

export function writeDiscovery(
  req: FastifyRequest,
  reply: FastifyReply,
  key: string,
  value: object,
) {
  const payload = JSON.stringify(value);
  const revision = hash(key + '/' + payload);
  const etag = '"' + revision + '"';
  const rawMatch = req.headers['if-none-match'];
  const matchedToken = rawMatch
    ?.split(',')
    .map((entry) => entry.trim())
    .find((entry) => entry === '*' || entry === etag || entry === `W/${etag}`);
  if (matchedToken) {
    reply.header('ETag', matchedToken === `W/${etag}` ? matchedToken : etag);
    return reply.code(304).send();
  }
  reply.header('ETag', etag);
  return reply.type('application/json; charset=utf-8').send(payload);
}

function stableDiscoveryRow(session: Session) {
  if (!session.device) return session;
  const { lastSeen: _heartbeat, ...device } = session.device;
  return { ...session, device };
}

export interface AgentReadScope {
  key: string;
  includeCenter: boolean;
  devices: () => MaybePromise<Device[]>;
  filterCatalog: (list: SessionList) => MaybePromise<SessionList>;
}

export function agentReadRoutes(
  api: FastifyInstance,
  service: PierService,
  eventsInput: EventStoreInput,
  directory: SessionDirectory,
  center: Device,
  devices: () => MaybePromise<Device[]>,
  isPairedNode: () => MaybePromise<boolean>,
  sanitizeDetail?: (req: FastifyRequest, detail: Detail) => MaybePromise<Detail>,
  scopeForRequest?: (req: FastifyRequest) => AgentReadScope | undefined,
) {
  const events = asEventStorage(eventsInput);
  api.get('/workspace/devices', async (req, reply) => {
    if (await isPairedNode())
      throw new PierError(
        'workspace_requires_center',
        '设备目录由汇总中心提供。请通过工作区工具读取。',
        409,
      );
    const reqScope = scopeForRequest?.(req);
    const rawList = await directory.read();
    const list = reqScope ? await reqScope.filterCatalog(rawList) : rawList;
    const counts = new Map<string, number>();
    for (const session of list.sessions) {
      const id = session.device?.id ?? center.id;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const visibleDevices = reqScope
      ? [...(reqScope.includeCenter ? [center] : []), ...(await reqScope.devices())]
      : [center, ...(await devices())];
    return writeDiscovery(
      req,
      reply,
      'workspace-devices-v1' + (reqScope ? '/' + reqScope.key : ''),
      {
        workspaceId: center.id,
        devices: visibleDevices.map((device) => ({
          ...device,
          sessionCount: counts.get(device.id) ?? 0,
        })),
      },
    );
  });

  api.get<{
    Querystring: {
      query?: string;
      agent?: Agent;
      deviceId?: string;
      collaboration?: CollaborationFilter;
      limit?: string;
      cursor?: string;
    };
  }>(
    '/sessions/search',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            query: { type: 'string', maxLength: 512 },
            agent: { type: 'string', pattern: agentIdPattern.source },
            deviceId: { type: 'string', minLength: 1, maxLength: 128 },
            collaboration: { type: 'string', enum: [...collaborationFilters] },
            limit: { type: 'string', maxLength: 3 },
            cursor: { type: 'string', maxLength: 512, pattern: '^[A-Za-z0-9_-]+$' },
          },
        },
      },
    },
    async (req, reply) => {
      const { query = '', agent, deviceId, collaboration, cursor } = req.query;
      const limit = count(
        req.query.limit,
        conversationLimits.defaultMatches,
        conversationLimits.maxMatches,
      );
      const reqScope = scopeForRequest?.(req);
      const scope = hash(
        JSON.stringify([
          center.id,
          ...(reqScope ? [reqScope.key] : []),
          query.normalize('NFKC').trim().toLowerCase(),
          agent,
          deviceId,
          ...(collaboration ? [collaboration] : []),
        ]),
      );
      const after = cursor && decodeCursor(cursor, scope);
      const rawList = await directory.read();
      const list = reqScope ? await reqScope.filterCatalog(rawList) : rawList;
      const { matches, next } = selectSessionPage({ ...list, machineId: hostname() }, query, {
        agent,
        deviceId,
        collaboration,
        center,
        limit,
        ...(after && { after }),
      });
      req.log.debug(
        {
          matches: matches.totalMatches,
          returned: matches.sessions.length,
          issues: matches.issues.length,
        },
        'pier.agent.find',
      );
      return writeDiscovery(req, reply, 'workspace-search-v1/' + scope, {
        ...matches,
        workspaceId: center.id,
        sessions: matches.sessions.map(stableDiscoveryRow),
        ...(next && {
          nextCursor: Buffer.from(JSON.stringify({ ...next, scope })).toString('base64url'),
        }),
      });
    },
  );
  api.get<{ Params: { id: string }; Querystring: { turns?: string } }>(
    '/sessions/:id/conversation',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', maxLength: 200 } },
        },
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { turns: { type: 'string', maxLength: 3 } },
        },
      },
    },
    async (req, reply) => {
      const turns = count(
        req.query.turns,
        conversationLimits.defaultTurns,
        conversationLimits.maxTurns,
      );
      // Bound the originating read before device transport; summaries never need raw tool bodies.
      // Re-check native identity, visibility, contents and sending capability on every read.
      // An event cursor or updatedAt alone cannot prove this representation is unchanged.
      const rawDetail = await events.read(req.params.id, () =>
        service.read(req.params.id, { recentTurns: turns, toolBodies: 'on-demand' }),
      );
      const view = selectConversation(
        sanitizeDetail ? await sanitizeDetail(req, rawDetail) : rawDetail,
        turns,
      );
      const serialized = JSON.stringify(view);
      const revision = createHash('sha256')
        .update('conversation-v1/' + turns + '/')
        .update(serialized)
        .digest('hex');
      const tag = '"' + revision + '"';
      reply.header('ETag', tag);
      const match =
        req.headers['if-none-match']?.split(',').some((value) => {
          const candidate = value.trim().replace(/^W\//, '');
          return candidate === tag || candidate === '*';
        }) ?? false;
      req.log.debug(
        {
          session: req.params.id,
          turns,
          exchanges: view.exchanges.length,
          revision,
          unchanged: match,
        },
        'pier.agent.read',
      );
      if (match) return reply.code(304).send();
      return reply.type('application/json; charset=utf-8').send(serialized);
    },
  );
}
