import { PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { resolveTrustedMcpCaptain } from './identity.ts';
import {
  CAPTAIN_OVERVIEW_MATTERS_MAX_LIMIT,
  CAPTAIN_OVERVIEW_MAX_OFFSET,
  CAPTAIN_OVERVIEW_ROUTES_MAX_LIMIT,
  CAPTAIN_OVERVIEW_RUNTIME_MAX_LIMIT,
  captainMattersOverviewInputSchema,
  captainOverviewMatterStatusValues,
  captainOverviewRouteStateValues,
  captainRoutesListInputSchema,
  captainRuntimeActivityStateValues,
  captainRuntimeOverviewInputSchema,
} from './schemas-overview.ts';
import type { CaptainService } from './service.ts';
import { CaptainOverviewService } from './service-overview.ts';

export function createCaptainOverviewTools(service: CaptainService): PluginAgentToolDefinition[] {
  const overview = new CaptainOverviewService(service);

  const mattersOverviewTool: PluginAgentToolDefinition = {
    name: 'captain_matters_overview',
    title: 'Query Captain Matters Overview',
    description:
      'Read-only paginated overview of all eligible Matters in this Captain scope (no 8-item cap) with parent/child hierarchy, active lead activity, open inbox counts, and active delegation counts (zero transcript/memory/delegation bodies).',
    access: 'read',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        parentMatterId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Filter direct children of a Matter ID, or "root" for top-level Matters.',
        },
        status: {
          type: 'string',
          enum: [...captainOverviewMatterStatusValues],
          description: 'Filter by Matter status (default "active").',
        },
        query: {
          type: 'string',
          maxLength: 256,
          description: 'Optional keyword substring filter on Matter title or ID.',
        },
        includeMuted: {
          type: 'boolean',
          description: 'Include muted Matters (isolated Matters are always excluded).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: CAPTAIN_OVERVIEW_MATTERS_MAX_LIMIT,
          description: 'Page size (default 50, max 100).',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          maximum: CAPTAIN_OVERVIEW_MAX_OFFSET,
          description: 'Pagination offset (default 0).',
        },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainMattersOverviewInputSchema.safeParse(rawInput ?? {});
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_matters_overview 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: false,
      });
      return overview.getMattersOverview({ captain, subject }, parsed.data);
    },
  };

  const runtimeOverviewTool: PluginAgentToolDefinition = {
    name: 'captain_runtime_overview',
    title: 'Query Captain Runtime Overview',
    description:
      'Read-only cross-device runtime situational overview for this Captain scope: state/device summary, active/failed/waiting session list, and metadata-only active delegations.',
    access: 'read',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        states: {
          type: 'array',
          minItems: 1,
          maxItems: captainRuntimeActivityStateValues.length,
          items: { type: 'string', enum: [...captainRuntimeActivityStateValues] },
          description:
            'Activity states to include in sessions[] (default ["running","failed","waiting-approval","waiting-input"]).',
        },
        deviceId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Optional device ID filter (use "local" for the local Hub).',
        },
        matterId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Optional Matter ID filter.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: CAPTAIN_OVERVIEW_RUNTIME_MAX_LIMIT,
          description: 'Maximum sessions/delegations returned (default 50, max 100).',
        },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainRuntimeOverviewInputSchema.safeParse(rawInput ?? {});
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_runtime_overview 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: false,
      });
      return overview.getRuntimeOverview({ captain, subject }, parsed.data);
    },
  };

  const routesListTool: PluginAgentToolDefinition = {
    name: 'captain_routes_list',
    title: 'List Captain Route Delivery History',
    description:
      'Read-only paginated list of this Captain’s historical captain_route dispatches enriched with live targetMatterStatus and targetLeadActivity.',
    access: 'read',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        state: {
          type: 'string',
          enum: [...captainOverviewRouteStateValues],
          description: 'Optional route state filter.',
        },
        matterId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Optional target Matter ID filter.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: CAPTAIN_OVERVIEW_ROUTES_MAX_LIMIT,
          description: 'Page size (default 30, max 100).',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          maximum: CAPTAIN_OVERVIEW_MAX_OFFSET,
          description: 'Pagination offset (default 0).',
        },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainRoutesListInputSchema.safeParse(rawInput ?? {});
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_routes_list 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: false,
      });
      return overview.listRoutesOverview({ captain, subject }, parsed.data);
    },
  };

  return [mattersOverviewTool, runtimeOverviewTool, routesListTool];
}
