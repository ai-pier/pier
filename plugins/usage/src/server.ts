import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { UsageCollector } from './collector.ts';
import { formatCallsCsv, formatSummaryCsv } from './export-format.ts';
import { UsageFederationSync } from './federation.ts';
import {
  usageAccuracies,
  usageExportFormats,
  usageGranularities,
  usageGroupByValues,
  usageLimits,
  usageRangePresets,
  usageSplitByValues,
  type UsageAccuracy,
  type UsageBreakdownResponse,
  type UsageExportFormat,
  type UsageExportQuery,
  type UsageGranularity,
  type UsageGroupBy,
  type UsagePluginOptions,
  type UsageRangePreset,
  type UsageSessionsQuery,
  type UsageSplitBy,
  type UsageSummaryQuery,
  type UsageTimeseriesQuery,
} from './model.ts';
import { withDiskSnapshot } from './session-health.ts';
import { probeSessionDiskAsync } from './session-health-disk.ts';
import { registerUsageSessionHealthProvider } from './session-health-provider.ts';
import { UsageStore } from './store.ts';
import { PostgresUsageStore } from './store-postgres.ts';
import type { UsageStoreLike } from './store-types.ts';
import { usageTools } from './tools.ts';
import { registerObservabilityRoute } from './observability-routes.ts';
import { registerQuotaRoutes } from './quota-routes.ts';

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
  refresh?: string;
};

type RawSummaryQuery = RawFilterQuery & {
  groupBy?: string;
  limit?: string;
};

type RawSessionsListQuery = RawFilterQuery & {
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
  device?: string;
  refresh?: string;
};

type RawChannelsQuery = {
  scope?: string;
  device?: string;
  refresh?: string;
};

type RawDevicesQuery = {
  scope?: string;
  refresh?: string;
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
  refresh: boolFlagSchema,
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

const sessionsListQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...filterQueryProperties,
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
    device: { type: 'string', maxLength: 128 },
    refresh: boolFlagSchema,
  },
};

const channelsQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    scope: { type: 'string', maxLength: 128 },
    device: { type: 'string', maxLength: 128 },
    refresh: boolFlagSchema,
  },
};

const devicesQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    scope: { type: 'string', maxLength: 128 },
    refresh: boolFlagSchema,
  },
};

const rescanBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    full: { type: 'boolean' },
    deviceId: { type: 'string', minLength: 1, maxLength: 128 },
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
    ...(raw.refresh !== undefined && { refresh: parseBool(raw.refresh, false) }),
  };
}

function extractRemoteDeviceFromSessionId(sessionId: string): string | undefined {
  const m = /^device\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\./i.exec(sessionId);
  return m ? m[1] : undefined;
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

export async function registerUsageServer(
  host: PierPluginServerHost,
  directOptions: UsagePluginOptions = {},
): Promise<{
  store: UsageStoreLike;
  collector: UsageCollector;
  federation: UsageFederationSync;
  close(): Promise<void>;
}> {
  const options = resolvePluginOptions(host, directOptions);
  const quota = await registerQuotaRoutes(host);
  let store: UsageStoreLike;
  if (host.database) {
    const pgStore = new PostgresUsageStore(host.database);
    await pgStore.init();
    store = pgStore;
  } else {
    store = new UsageStore(host.stateDir);
  }
  const collector = new UsageCollector(host, store, options);
  const federation = new UsageFederationSync(host, store, options);

  const retentionOpts = {
    ...(options.hotRetentionDays !== undefined && { hotRetentionDays: options.hotRetentionDays }),
    ...(options.hourRollupRetentionDays !== undefined && {
      hourRollupRetentionDays: options.hourRollupRetentionDays,
    }),
    ...(options.dayRollupRetentionDays !== undefined && {
      dayRollupRetentionDays: options.dayRollupRetentionDays,
    }),
  };
  const runMaintenance = () => {
    try {
      if (store instanceof UsageStore) {
        const result = store.runMaintenance(Date.now(), retentionOpts);
        if (result.prunedCalls > 0 || result.prunedHourRollups > 0 || result.prunedDayRollups > 0) {
          host.log('info', 'pier.usage.maintenance_pruned', result);
        }
      } else {
        Promise.resolve(store.pruneRetention(Date.now(), retentionOpts)).catch((err: unknown) =>
          host.log('warn', 'pier.usage.maintenance_failed', {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    } catch (err) {
      host.log('warn', 'pier.usage.maintenance_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
  const maintenanceStartupTimer = setTimeout(runMaintenance, 30_000);
  maintenanceStartupTimer.unref?.();
  const maintenanceInterval = setInterval(runMaintenance, 24 * 60 * 60 * 1000);
  maintenanceInterval.unref?.();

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

  async function normalizeDeviceFilter(rawDevice?: string): Promise<string | undefined> {
    if (!rawDevice) return undefined;
    const trimmed = rawDevice.trim();
    if (!trimmed) return undefined;
    if (trimmed === 'local') {
      const local = await collector.resolveLocalDevice();
      return local.id;
    }
    return trimmed;
  }

  async function prepareFederatedQueryContext(
    req: FastifyRequest,
    scope: { visibleSessionIds?: string[] },
    opts: { refresh?: boolean; device?: string },
  ) {
    const normalizedDevice = await normalizeDeviceFilter(opts.device);
    await federation.ensureFreshForQuery({
      refresh: opts.refresh,
      device: normalizedDevice,
      request: req,
    });
    const localDevice = await collector.resolveLocalDevice();
    const deviceSnap = await federation.buildDeviceStatuses({
      request: req,
      visibleSessionIds: scope.visibleSessionIds,
      localDeviceId: localDevice.id,
    });
    return {
      normalizedDevice,
      devices: deviceSnap.devices,
      devicesById: deviceSnap.devicesById,
      lastFederatedSyncAt: deviceSnap.lastFederatedSyncAt,
      providersById: collector.getProvidersMap(),
    };
  }

  for (const tool of usageTools) {
    host.registerAgentTool(tool);
  }
  registerUsageSessionHealthProvider(host, store, collector);

  host.registerRoutes(
    (apiInstance) => {
      const api = apiInstance as FastifyInstance;

      api.get<{ Querystring: RawSummaryQuery }>(
        '/plugins/usage/summary',
        { schema: { querystring: summaryQuerySchema } },
        async (req) => {
          const scope = await resolveRequestScope(req, req.query.scope);
          const filter = parseFilterQuery(req.query);
          const ctx = await prepareFederatedQueryContext(req, scope, {
            refresh: filter.refresh,
            device: filter.device,
          });
          const query: UsageSummaryQuery = {
            ...filter,
            ...(ctx.normalizedDevice && { device: ctx.normalizedDevice }),
            ...(req.query.groupBy && { groupBy: req.query.groupBy as UsageGroupBy }),
            ...(req.query.limit && { limit: Number(req.query.limit) }),
          };
          return await store.querySummary(query, {
            visibleSessionIds: scope.visibleSessionIds,
            providersById: ctx.providersById,
            devicesById: ctx.devicesById,
            devices: ctx.devices,
            lastFederatedSyncAt: ctx.lastFederatedSyncAt,
          });
        },
      );

      api.get<{ Querystring: RawSummaryQuery }>(
        '/plugins/usage/breakdown',
        { schema: { querystring: summaryQuerySchema } },
        async (req): Promise<UsageBreakdownResponse> => {
          const scope = await resolveRequestScope(req, req.query.scope);
          const filter = parseFilterQuery(req.query);
          const ctx = await prepareFederatedQueryContext(req, scope, {
            refresh: filter.refresh,
            device: filter.device,
          });
          const query: UsageSummaryQuery = {
            ...filter,
            ...(ctx.normalizedDevice && { device: ctx.normalizedDevice }),
            ...(req.query.groupBy && { groupBy: req.query.groupBy as UsageGroupBy }),
            ...(req.query.limit && { limit: Number(req.query.limit) }),
          };
          const sum = await store.querySummary(query, {
            visibleSessionIds: scope.visibleSessionIds,
            providersById: ctx.providersById,
            devicesById: ctx.devicesById,
            devices: ctx.devices,
            lastFederatedSyncAt: ctx.lastFederatedSyncAt,
          });
          return {
            range: sum.range,
            totals: sum.totals,
            groupBy: sum.groupBy,
            groups: sum.groups,
            coverage: sum.coverage,
            ...(sum.devices && { devices: sum.devices }),
          };
        },
      );

      api.get<{ Querystring: RawTimeseriesQuery }>(
        '/plugins/usage/timeseries',
        { schema: { querystring: timeseriesQuerySchema } },
        async (req) => {
          const scope = await resolveRequestScope(req, req.query.scope);
          const filter = parseFilterQuery(req.query);
          const ctx = await prepareFederatedQueryContext(req, scope, {
            refresh: filter.refresh,
            device: filter.device,
          });
          const query: UsageTimeseriesQuery = {
            ...filter,
            ...(ctx.normalizedDevice && { device: ctx.normalizedDevice }),
            ...(req.query.granularity && {
              granularity: req.query.granularity as UsageGranularity,
            }),
            ...(req.query.splitBy && { splitBy: req.query.splitBy as UsageSplitBy }),
            includeHeatmap: parseBool(req.query.includeHeatmap, true),
          };
          return await store.queryTimeseries(query, {
            visibleSessionIds: scope.visibleSessionIds,
            providersById: ctx.providersById,
            devicesById: ctx.devicesById,
            devices: ctx.devices,
            lastFederatedSyncAt: ctx.lastFederatedSyncAt,
          });
        },
      );

      registerObservabilityRoute(api, {
        store,
        resolveRequestScope,
        prepareFederatedQueryContext,
      });

      api.get<{ Querystring: RawSessionsListQuery }>(
        '/plugins/usage/sessions',
        { schema: { querystring: sessionsListQuerySchema } },
        async (req) => {
          const scope = await resolveRequestScope(req, req.query.scope);
          const filter = parseFilterQuery(req.query);
          const ctx = await prepareFederatedQueryContext(req, scope, {
            refresh: filter.refresh,
            device: filter.device,
          });
          const query: UsageSessionsQuery = {
            ...filter,
            ...(ctx.normalizedDevice && { device: ctx.normalizedDevice }),
            ...(req.query.limit && { limit: Number(req.query.limit) }),
          };
          return await store.querySessions(query, {
            visibleSessionIds: scope.visibleSessionIds,
            providersById: ctx.providersById,
            devicesById: ctx.devicesById,
            devices: ctx.devices,
            lastFederatedSyncAt: ctx.lastFederatedSyncAt,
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
          const refresh = parseBool(req.query.refresh, false);
          const normalizedDevice = await normalizeDeviceFilter(req.query.device);
          const targetDevice =
            normalizedDevice ?? extractRemoteDeviceFromSessionId(req.params.sessionId);
          if (targetDevice || refresh) {
            await federation.ensureFreshForQuery({
              refresh,
              device: targetDevice,
              request: req,
            });
          }
          const localDevice = await collector.resolveLocalDevice();
          const deviceSnap = await federation.buildDeviceStatuses({
            request: req,
            visibleSessionIds: principal.role === 'admin' ? undefined : [req.params.sessionId],
            localDeviceId: localDevice.id,
          });
          const sessionResp = await store.querySession(req.params.sessionId, {
            includeSubagents: parseBool(req.query.includeSubagents, true),
            ...(req.query.limit && { limit: Number(req.query.limit) }),
            ...(normalizedDevice && { device: normalizedDevice }),
            skipCache: refresh,
            providersById: collector.getProvidersMap(),
            devicesById: deviceSnap.devicesById,
            devices: deviceSnap.devices,
          });
          const isLocalSession =
            (!sessionResp.deviceId || sessionResp.deviceId === localDevice.id) &&
            (!targetDevice || targetDevice === localDevice.id);
          if (sessionResp.health && isLocalSession && store.getSessionSourceInfo) {
            try {
              const sourceInfo = await store.getSessionSourceInfo(req.params.sessionId, {
                ...(normalizedDevice && { device: normalizedDevice }),
              });
              if (sourceInfo?.sourceFile) {
                const liveDisk = await probeSessionDiskAsync(sourceInfo);
                if (liveDisk.bytes > 0 || liveDisk.storageKind !== 'unknown') {
                  sessionResp.health = withDiskSnapshot(sessionResp.health, liveDisk);
                }
              }
            } catch {
              /* fail-safe: keep watermark-derived health without blocking session endpoint */
            }
          }
          return sessionResp;
        },
      );

      api.get<{ Querystring: RawChannelsQuery }>(
        '/plugins/usage/channels',
        { schema: { querystring: channelsQuerySchema } },
        async (req) => {
          const scope = await resolveRequestScope(req, req.query?.scope);
          const refresh = parseBool(req.query?.refresh, false);
          const ctx = await prepareFederatedQueryContext(req, scope, {
            refresh,
            device: req.query?.device,
          });
          return await store.queryChannels({
            visibleSessionIds: scope.visibleSessionIds,
            providersById: ctx.providersById,
            ...(ctx.normalizedDevice && { device: ctx.normalizedDevice }),
          });
        },
      );

      api.get<{ Querystring: RawDevicesQuery }>(
        '/plugins/usage/devices',
        { schema: { querystring: devicesQuerySchema } },
        async (req) => {
          const scope = await resolveRequestScope(req, req.query?.scope);
          const refresh = parseBool(req.query?.refresh, false);
          const ctx = await prepareFederatedQueryContext(req, scope, { refresh });
          return {
            devices: ctx.devices,
            lastFederatedSyncAt: ctx.lastFederatedSyncAt,
          };
        },
      );

      api.get<{ Querystring: RawExportQuery }>(
        '/plugins/usage/export',
        { schema: { querystring: exportQuerySchema } },
        async (req, reply: FastifyReply) => {
          const scope = await resolveRequestScope(req, req.query.scope);
          const format: UsageExportFormat = (req.query.format as UsageExportFormat) || 'json';
          const view = req.query.view === 'calls' ? 'calls' : 'summary';
          const filter = parseFilterQuery(req.query);
          const ctx = await prepareFederatedQueryContext(req, scope, {
            refresh: filter.refresh,
            device: filter.device,
          });
          const query: UsageExportQuery = {
            ...filter,
            ...(ctx.normalizedDevice && { device: ctx.normalizedDevice }),
            ...(req.query.groupBy && { groupBy: req.query.groupBy as UsageGroupBy }),
            ...(req.query.limit && { limit: Number(req.query.limit) }),
            format,
            view,
          };

          if (view === 'calls') {
            const calls = await store.queryCallsForExport(
              query,
              {
                visibleSessionIds: scope.visibleSessionIds,
                providersById: ctx.providersById,
                devicesById: ctx.devicesById,
              },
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

          const summary = await store.querySummary(query, {
            visibleSessionIds: scope.visibleSessionIds,
            providersById: ctx.providersById,
            devicesById: ctx.devicesById,
            devices: ctx.devices,
            lastFederatedSyncAt: ctx.lastFederatedSyncAt,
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

      api.post<{ Body?: { full?: boolean; deviceId?: string } }>(
        '/plugins/usage/rescan',
        { schema: { body: rescanBodySchema } },
        async (req) => {
          const principal = host.getRequestPrincipal(req);
          if (!principal || principal.role !== 'admin') {
            throw new PierError('forbidden', '仅工作区管理员可触发重扫。', 403);
          }
          const full = Boolean(req.body?.full);
          const targetDeviceId = await normalizeDeviceFilter(req.body?.deviceId);
          const localDevice = await collector.resolveLocalDevice();
          const shouldScanLocal = !targetDeviceId || targetDeviceId === localDevice.id;
          const shouldSyncRemote = !targetDeviceId || targetDeviceId !== localDevice.id;

          const [localRes, federatedRes] = await Promise.all([
            shouldScanLocal
              ? collector.scan({ full })
              : (async () => ({
                  scannedFiles: 0,
                  updatedFiles: 0,
                  callsUpserted: 0,
                  durationMs: 0,
                  lastScanAt: (await store.getMeta('last_scan_at')) ?? new Date().toISOString(),
                }))(),
            shouldSyncRemote
              ? federation.syncDevices({
                  force: true,
                  full,
                  deviceId:
                    targetDeviceId && targetDeviceId !== localDevice.id
                      ? targetDeviceId
                      : undefined,
                })
              : Promise.resolve(undefined),
          ]);

          return {
            ...localRes,
            ...(federatedRes && { federated: federatedRes }),
          };
        },
      );
    },
    { allowUserPrincipals: true },
  );

  collector.start();
  federation.start();

  return {
    store,
    collector,
    federation,
    async close() {
      clearTimeout(maintenanceStartupTimer);
      clearInterval(maintenanceInterval);
      await quota.close();
      await federation.close();
      await collector.close();
      await store.close();
    },
  };
}
