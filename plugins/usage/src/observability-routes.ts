import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import { usageAccuracies, type UsageAccuracy } from './model.ts';
import {
  USAGE_OBSERVABILITY_MAX_WEEKS,
  USAGE_OBSERVABILITY_MIN_WEEKS,
  type UsageObservabilityQuery,
} from './observability-model.ts';
import { queryUsageObservability } from './observability-query.ts';
import type { QueryScopeOptions, UsageStoreLike } from './store-types.ts';

interface RawObservabilityQuery {
  weeks?: string;
  tz?: string;
  device?: string;
  runtime?: string;
  channel?: string;
  model?: string;
  project?: string;
  includeSubagents?: string;
  accuracy?: string;
  scope?: string;
  refresh?: string;
}

const boolFlagSchema = { type: 'string', enum: ['0', '1', 'true', 'false'] };

const observabilityQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    weeks: { type: 'string', pattern: '^[0-9]{1,2}$' },
    tz: { type: 'string', maxLength: 64 },
    device: { type: 'string', maxLength: 128 },
    runtime: { type: 'string', maxLength: 64 },
    channel: { type: 'string', maxLength: 128 },
    model: { type: 'string', maxLength: 128 },
    project: { type: 'string', maxLength: 256 },
    includeSubagents: boolFlagSchema,
    accuracy: { type: 'string', enum: ['all', ...usageAccuracies] },
    scope: { type: 'string', maxLength: 128 },
    refresh: boolFlagSchema,
  },
};

export interface RegisterObservabilityRouteDeps {
  store: UsageStoreLike;
  resolveRequestScope(
    req: FastifyRequest,
    scopeParam?: string,
  ): Promise<{ visibleSessionIds?: string[] }>;
  prepareFederatedQueryContext(
    req: FastifyRequest,
    scope: { visibleSessionIds?: string[] },
    opts: { refresh?: boolean; device?: string },
  ): Promise<QueryScopeOptions & { normalizedDevice?: string }>;
}

export function registerObservabilityRoute(
  api: FastifyInstance,
  deps: RegisterObservabilityRouteDeps,
): void {
  api.get<{ Querystring: RawObservabilityQuery }>(
    '/plugins/usage/observability',
    { schema: { querystring: observabilityQuerySchema } },
    async (req) => {
      let weeks: number | undefined;
      if (req.query.weeks !== undefined) {
        const parsed = Number(req.query.weeks);
        if (
          !Number.isInteger(parsed) ||
          parsed < USAGE_OBSERVABILITY_MIN_WEEKS ||
          parsed > USAGE_OBSERVABILITY_MAX_WEEKS
        ) {
          throw new PierError(
            'invalid_request',
            `Parameter weeks must be an integer between ${USAGE_OBSERVABILITY_MIN_WEEKS} and ${USAGE_OBSERVABILITY_MAX_WEEKS}.`,
            400,
          );
        }
        weeks = parsed;
      }

      const scope = await deps.resolveRequestScope(req, req.query.scope);
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const ctx = await deps.prepareFederatedQueryContext(req, scope, {
        refresh,
        device: req.query.device,
      });

      const query: UsageObservabilityQuery = {
        ...(weeks !== undefined && { weeks }),
        ...(req.query.tz && { tz: req.query.tz }),
        ...(ctx.normalizedDevice && { device: ctx.normalizedDevice }),
        ...(req.query.runtime && { runtime: req.query.runtime }),
        ...(req.query.channel && { channel: req.query.channel }),
        ...(req.query.model && { model: req.query.model }),
        ...(req.query.project && { project: req.query.project }),
        ...(req.query.includeSubagents !== undefined && {
          includeSubagents:
            req.query.includeSubagents === '1' || req.query.includeSubagents === 'true',
        }),
        ...(req.query.accuracy && { accuracy: req.query.accuracy as 'all' | UsageAccuracy }),
        ...(req.query.scope && { scope: req.query.scope }),
        ...(refresh && { refresh: true }),
      };

      return await queryUsageObservability(deps.store, query, {
        visibleSessionIds: scope.visibleSessionIds,
        providersById: ctx.providersById,
        devicesById: ctx.devicesById,
        devices: ctx.devices,
        lastFederatedSyncAt: ctx.lastFederatedSyncAt,
      });
    },
  );
}
