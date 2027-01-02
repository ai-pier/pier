import { PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { resolveTrustedMcpCaptain } from './identity.ts';
import { captainCandidatesInputSchema, captainRouteInputSchema } from './schemas.ts';
import type { CaptainService } from './service.ts';
import { createCaptainContextTools } from './tools-context.ts';
import { createCaptainInboxTools } from './tools-inbox.ts';
import { createCaptainInboxCreateTool } from './tools-inbox-create.ts';
import { createCaptainOpsTools } from './tools-ops.ts';
import { createCaptainOverviewTools } from './tools-overview.ts';
import { createCaptainSelfHandoverTools } from './tools-self-handover.ts';

export function createCaptainTools(service: CaptainService): PluginAgentToolDefinition[] {
  const candidatesTool: PluginAgentToolDefinition = {
    name: 'captain_candidates',
    title: 'Query Captain Candidate Matters',
    description:
      'Read-only ultra-thin list of eligible active Matters in the current Captain scope (max 8 items; no memory body, roster, or transcript).',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          maxLength: 256,
          description: 'Optional short keyword or topic to narrow active Matters.',
        },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainCandidatesInputSchema.safeParse(rawInput ?? {});
      if (!parsed.success) {
        throw new PierError('invalid_request', 'captain_candidates 参数无效。', 400);
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: false,
      });
      const candidates = await service.routing.getCandidates({
        captain,
        subject,
        query: parsed.data.query,
      });
      return { candidates };
    },
  };

  const routeTool: PluginAgentToolDefinition = {
    name: 'captain_route',
    title: 'Route Task to Existing or New Matter',
    description:
      'Atomically dispatch an isolated user intent to an existing Matter lead (dispatch_existing), bootstrap a new isolated Matter (create_matter), or pause for user disambiguation (ask_user).',
    access: 'read-write',
    inputSchema: {
      type: 'object',
      required: ['action', 'itemKey', 'intent'],
      properties: {
        action: {
          type: 'string',
          enum: ['dispatch_existing', 'create_matter', 'ask_user'],
        },
        itemKey: { type: 'string', minLength: 1, maxLength: 64 },
        intent: { type: 'string', minLength: 1, maxLength: 4000 },
        matterId: { type: 'string', minLength: 1, maxLength: 128 },
        title: { type: 'string', minLength: 1, maxLength: 120 },
        matterIds: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: { type: 'string', minLength: 1, maxLength: 128 },
        },
        reason: { type: 'string', enum: ['ambiguous', 'duplicate_in_progress'] },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainRouteInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_route 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: true,
      });
      const outcome = await service.routing.executeMcpRoute({
        captain,
        subject,
        input: parsed.data,
      });
      return {
        routeId: outcome.route.id,
        state: outcome.route.state,
        ...(outcome.receipt && { receipt: outcome.receipt }),
        ...(outcome.choice && {
          choice: {
            id: outcome.choice.id,
            reason: outcome.choice.reason,
            version: outcome.choice.version,
            options: outcome.choice.options,
          },
        }),
        ...(outcome.replayed && { replayed: true }),
      };
    },
  };

  return [
    candidatesTool,
    routeTool,
    ...createCaptainInboxTools(service),
    createCaptainInboxCreateTool(service),
    ...createCaptainOverviewTools(service),
    ...createCaptainOpsTools(service),
    ...createCaptainContextTools(service),
    ...createCaptainSelfHandoverTools(service),
  ];
}
