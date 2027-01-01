import { PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { resolveTrustedMcpCaptain } from './identity.ts';
import { captainSelfHandoverBodySchema } from './schemas-self-handover.ts';
import type { CaptainService } from './service.ts';

export function createCaptainSelfHandoverTools(
  service: CaptainService,
): PluginAgentToolDefinition[] {
  const handoverTool: PluginAgentToolDefinition = {
    name: 'captain_handover',
    title: 'Handover & Slim Current Captain Generation',
    description:
      'Losslessly hand over and slim the current Captain instance to generation N+1 with a compact bounded brief (pending inbox, recent routes, policies, scope) while preserving captain ID, inbox, routes, policies, and 1-hop redirect. Supports self-initiated invocation without deadlocking on the active turn; still blocks on in-flight dispatching routes unless force=true.',
    access: 'read-write',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        summary: {
          type: 'string',
          minLength: 1,
          maxLength: 1000,
          description: 'Concise handover summary for generation N+1.',
        },
        note: {
          type: 'string',
          minLength: 1,
          maxLength: 1500,
          description: 'Optional supplemental handover notes.',
        },
        reason: {
          type: 'string',
          minLength: 1,
          maxLength: 500,
          description: 'Reason for handover/slimming (e.g. context bloat or user request).',
        },
        agent: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Optional target runtime agent (e.g. agy, codex, claude).',
        },
        provider: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Optional target provider ID.',
        },
        model: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Optional target model ID.',
        },
        effort: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Optional reasoning effort level.',
        },
        permissionMode: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Optional permission mode override.',
        },
        cwd: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description: 'Optional working directory override.',
        },
        force: {
          type: 'boolean',
          description: 'Force handover even if dispatching routes or waiting gates are active.',
        },
        requestId: {
          type: 'string',
          format: 'uuid',
          description: 'Optional UUID for idempotent handover replay.',
        },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainSelfHandoverBodySchema.safeParse(rawInput ?? {});
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_handover 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: true,
      });
      return service.selfHandover.handoverFromMcp({
        captain,
        subject,
        callerSessionId: ctx.callerSessionId,
        input: parsed.data,
      });
    },
  };

  return [handoverTool];
}
