import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { UsageCollector } from './collector.ts';
import { formatCallsCsv, formatSummaryCsv } from './export-format.ts';
import {
  usageAccuracies,
  usageExportFormats,
  usageGranularities,
  usageGroupByValues,
  usageLimits,
  usageRangePresets,
  usageSplitByValues,
  type UsageAccuracy,
  type UsageExportFormat,
  type UsageExportQuery,
  type UsageGranularity,
  type UsageGroupBy,
  type UsagePluginOptions,
  type UsageRangePreset,
  type UsageSplitBy,
  type UsageSummaryQuery,
  type UsageTimeseriesQuery,
} from './model.ts';
import { UsageStore } from './store.ts';
import { usageTools } from './tools.ts';

type RawFilterQuery = {
  range?: string;
  since?: string;
  until?: string;
  tz?: string;
  channel?: string;
  runtime?: string;
  model?: string;
  device?: string;
  project?: string;
  sessionId?: string;
  includeSubagents?: string;
  accuracy?: string;
  scope?: string;
};

type RawSummaryQuery = RawFilterQuery & {
  groupBy?: string;
  limit?: string;
};

type RawTimeseriesQuery = RawFilterQuery & {
  granularity?: string;
  splitBy?: string;
  includeHeatmap?: string;
};

type RawExportQuery = RawSummaryQuery & {
  format?: string;
  view?: string;
};

type RawSessionQuery = {
  includeSubagents?: string;
  limit?: string;
};

const boolFlagSchema = { type: 'string', enum: ['0', '1', 'true', 'false'] };

const filterQueryProperties = {
  range: { type: 'string', enum: [...usageRangePresets] },
  since: { type: 'string', maxLength: 64 },
  until: { type: 'string', maxLength: 64 },
  tz: { type: 'string', maxLength: 64 },
  channel: { type: 'string', maxLength: 128 },
  runtime: { type: 'string', maxLength: 64 },
  model: { type: 'string', maxLength: 128 },
  device: { type: 'string', maxLength: 128 },
  project: { type: 'string', maxLength: 256 },
  sessionId: { type: 'string', maxLength: 200 },
  includeSubagents: boolFlagSchema,
  accuracy: { type: 'string', enum: ['all', ...usageAccuracies] },
  scope: { type: 'string', maxLength: 128 },
};

const summaryQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...filterQueryProperties,
    groupBy: { type: 'string', enum: [...usageGroupByValues] },
    limit: { type: 'string', pattern: '^[1-9][0-9]{0,2}$' },
  },
};

const timeseriesQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...filterQueryProperties,
    granularity: { type: 'string', enum: [...usageGranularities] },
    splitBy: { type: 'string', enum: [...usageSplitByValues] },
    includeHeatmap: boolFlagSchema,
  },
};

const exportQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...filterQueryProperties,
    groupBy: { type: 'string', enum: [...usageGroupByValues] },
    limit: { type: 'string', pattern: '^[1-9][0-9]{0,4}$' },
    format: { type: 'string', enum: [...usageExportFormats] },
    view: { type: 'string', enum: ['summary', 'calls'] },
  },
};

const sessionParamsSchema = {
  type: 'object',
  required: ['sessionId'],
  properties: {
    sessionId: { type: 'string', minLength: 1, maxLength: 200 },
  },
};

const sessionQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    includeSubagents: boolFlagSchema,
    limit: { type: 'string', pattern: '^[1-9][0-9]{0,3}$' },
  },
};

const rescanBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    full: { type: 'boolean' },
  },
};

function parseBool(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined) return defaultValue;
  return raw === '1' || raw === 'true';
}

function parseFilterQuery(raw: RawFilterQuery): UsageSummaryQuery {
  return {
    ...(raw.range && { range: raw.range as UsageRangePreset }),
    ...(raw.since && { since: raw.since }),
    ...(raw.until && { until: raw.until }),
    ...(raw.tz && { tz: raw.tz }),
    ...(raw.channel && { channel: raw.channel }),
    ...(raw.runtime && { runtime: raw.runtime }),
    ...(raw.model && { model: raw.model }),
    ...(raw.device && { device: raw.device }),
    ...(raw.project && { project: raw.project }),
    ...(raw.sessionId && { sessionId: raw.sessionId }),
    includeSubagents: parseBool(raw.includeSubagents, true),
    ...(raw.accuracy && { accuracy: raw.accuracy as 'all' | UsageAccuracy }),
    ...(raw.scope && { scope: raw.scope }),
  };
}

function resolvePluginOptions(
  host: PierPluginServerHost,
  direct: UsagePluginOptions,
): UsagePluginOptions {
  const hostOpts = host.options as Partial<UsagePluginOptions>;
  return {
    ...hostOpts,
    ...direct,
  };
}

export function registerUsageServer(
  host: PierPluginServerHost,
  directOptions: UsagePluginOptions = {},
): {
  store: UsageStore;
  collector: UsageCollector;
  close(): Promise<void>;
} {
  const options = resolvePluginOptions(host, directOptions);
  const store = new UsageStore(host.stateDir);
  const collector = new UsageCollector(host, store, options);

  async function resolveRequestScope(
    req: FastifyRequest,
    scopeParam?: string,
  ): Promise<{ visibleSessionIds?: string[] }> {
    const principal = host.getRequestPrincipal(req);
    if (!principal) {
      throw new PierError('forbidden', '此操作仅限已认证用户执行。', 403);
    }
    if (principal.role === 'admin') {
      return { visibleSessionIds: undefined };
    }
    const scope = scopeParam?.trim() || principal.id;
    const allowed = await host.authorizeResource(req, 'read', {
      type: 'usage-report',
      id: scope,
      ...(scope === principal.id && { ownerId: principal.id }),
    });
    if (!allowed) {
      throw new PierError('forbidden', '无权访问该范围的用量报表。', 403);
    }
    const listed = await host.listSessionsForRequest(req);
    return { visibleSessionIds: listed.sessions.map((s) => s.id) };
  }

  for (const tool of usageTools) {
    host.registerAgentTool(tool);
  }

  host.registerRoutes(
    (apiInstance) => {
      const api = apiInstance as FastifyInstance;

      api.get<{ Querystring: RawSummaryQuery }>(
        '/plugins/usage/summary',
        { schema: { querystring: summaryQuerySchema } },
        async (req) => {
          const scope = await resolveRequestScope(req, req.query.scope);
          const query: UsageSummaryQuery = {
            ...parseFilterQuery(req.query),
            ...(req.query.groupBy && { groupBy: req.query.groupBy as UsageGroupBy }),
            ...(req.query.limit && { limit: Number(req.query.limit) }),
          };
          return store.querySummary(query, {
            visibleSessionIds: scope.visibleSessionIds,
            providersById: collector.getProvidersMap(),
          });
        },
      );

      api.get<{ Querystring: RawTimeseriesQuery }>(
        '/plugins/usage/timeseries',
        { schema: { querystring: timeseriesQuerySchema } },
        async (req) => {
          const scope = await resolveRequestScope(req, req.query.scope);
          const query: UsageTimeseriesQuery = {
            ...parseFilterQuery(req.query),
            ...(req.query.granularity && {
              granularity: req.query.granularity as UsageGranularity,
            }),
            ...(req.query.splitBy && { splitBy: req.query.splitBy as UsageSplitBy }),
            includeHeatmap: parseBool(req.query.includeHeatmap, true),
          };
          return store.queryTimeseries(query, {
            visibleSessionIds: scope.visibleSessionIds,
            providersById: collector.getProvidersMap(),
          });
        },
      );

      api.get<{ Params: { sessionId: string }; Querystring: RawSessionQuery }>(
        '/plugins/usage/sessions/:sessionId',
        { schema: { params: sessionParamsSchema, querystring: sessionQuerySchema } },
        async (req) => {
          const principal = host.getRequestPrincipal(req);
          if (!principal) {
            throw new PierError('forbidden', '无权访问此会话用量。', 403);
          }
          const allowed = await host.authorizeSession(req, 'read', req.params.sessionId);
          if (!allowed) {
            throw new PierError('forbidden', '无权访问此会话用量。', 403);
          }
          return store.querySession(req.params.sessionId, {
            includeSubagents: parseBool(req.query.includeSubagents, true),
            ...(req.query.limit && { limit: Number(req.query.limit) }),
            providersById: collector.getProvidersMap(),
          });
        },
      );

      api.get<{ Querystring: { scope?: string } }>('/plugins/usage/channels', async (req) => {
        const scope = await resolveRequestScope(req, req.query?.scope);
        return store.queryChannels({
          visibleSessionIds: scope.visibleSessionIds,
          providersById: collector.getProvidersMap(),
        });
      });

      api.get<{ Querystring: RawExportQuery }>(
        '/plugins/usage/export',
        { schema: { querystring: exportQuerySchema } },
        async (req, reply: FastifyReply) => {
          const scope = await resolveRequestScope(req, req.query.scope);
          const format: UsageExportFormat = (req.query.format as UsageExportFormat) || 'json';
          const view = req.query.view === 'calls' ? 'calls' : 'summary';
          const query: UsageExportQuery = {
            ...parseFilterQuery(req.query),
            ...(req.query.groupBy && { groupBy: req.query.groupBy as UsageGroupBy }),
            ...(req.query.limit && { limit: Number(req.query.limit) }),
            format,
            view,
          };
          const providersById = collector.getProvidersMap();

          if (view === 'calls') {
            const calls = store.queryCallsForExport(
              query,
              { visibleSessionIds: scope.visibleSessionIds, providersById },
              query.limit ?? usageLimits.maxExportRows,
            );
            if (format === 'csv') {
              const csv = formatCallsCsv(calls);
              return reply
                .type('text/csv; charset=utf-8')
                .header('Content-Disposition', 'attachment; filename="pier-usage-calls.csv"')
                .header('Cache-Control', 'private, no-store')
                .send(csv);
            }
            return reply
              .type('application/json; charset=utf-8')
              .header('Content-Disposition', 'attachment; filename="pier-usage-calls.json"')
              .header('Cache-Control', 'private, no-store')
              .send({
                exportedAt: new Date().toISOString(),
                view: 'calls',
                count: calls.length,
                calls,
              });
          }

          const summary = store.querySummary(query, {
            visibleSessionIds: scope.visibleSessionIds,
            providersById,
          });
          if (format === 'csv') {
            const csv = formatSummaryCsv(summary);
            return reply
              .type('text/csv; charset=utf-8')
              .header('Content-Disposition', 'attachment; filename="pier-usage-summary.csv"')
              .header('Cache-Control', 'private, no-store')
              .send(csv);
          }

          return reply
            .type('application/json; charset=utf-8')
            .header('Content-Disposition', 'attachment; filename="pier-usage-summary.json"')
            .header('Cache-Control', 'private, no-store')
            .send({ exportedAt: new Date().toISOString(), view: 'summary', ...summary });
        },
      );

      api.post<{ Body?: { full?: boolean } }>(
        '/plugins/usage/rescan',
        { schema: { body: rescanBodySchema } },
        async (req) => {
          const principal = host.getRequestPrincipal(req);
          if (!principal || principal.role !== 'admin') {
            throw new PierError('forbidden', '仅工作区管理员可触发重扫。', 403);
          }
          return collector.scan({ full: Boolean(req.body?.full) });
        },
      );
    },
    { allowUserPrincipals: true },
  );

  collector.start();

  return {
    store,
    collector,
    async close() {
      await collector.close();
      store.close();
    },
  };
}
