import { PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { resolveTrustedMcpCaptain } from './identity.ts';
import {
  CAPTAIN_SESSION_TAIL_DEFAULT_TURNS,
  CAPTAIN_SESSION_TAIL_MAX_TURNS,
  captainDelegationGetInputSchema,
  captainMatterMemoriesListInputSchema,
  captainMatterMemoryGetInputSchema,
  captainSessionTailInputSchema,
} from './schemas-context.ts';
import type { CaptainService } from './service.ts';
import {
  getCaptainDelegation,
  getCaptainMatterMemory,
  getCaptainSessionTail,
  listCaptainMatterMemories,
} from './service-context.ts';

export function createCaptainContextTools(service: CaptainService): PluginAgentToolDefinition[] {
  const memoriesListTool: PluginAgentToolDefinition = {
    name: 'captain_matter_memories_list',
    title: 'List Matter Shared Memory Catalog',
    description:
      'Read-only ACL-scoped catalog of shared memory keys for a Matter (metadata + short first-line preview only; never dumps full long bodies). Use captain_matter_memory_get to read a specific memory in full.',
    access: 'read',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['matterId'],
      properties: {
        matterId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Target Matter ID within the current Captain scope.',
        },
        includeInherited: {
          type: 'boolean',
          description:
            'Include inherited ancestor and global memory entries (default true). Set false to list only own entries.',
        },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainMatterMemoriesListInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_matter_memories_list 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: false,
      });
      return listCaptainMatterMemories(service, { captain, subject }, parsed.data);
    },
  };

  const memoryGetTool: PluginAgentToolDefinition = {
    name: 'captain_matter_memory_get',
    title: 'Read Full Matter Shared Memory Body',
    description:
      'Read-only ACL-scoped fetch of the complete, untruncated content of a single shared memory entry by matterId and key (with optional inherited ancestor/global lookup).',
    access: 'read',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['matterId', 'key'],
      properties: {
        matterId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Target Matter ID within the current Captain scope.',
        },
        key: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Shared memory key to read in full.',
        },
        includeInherited: {
          type: 'boolean',
          description:
            'Allow resolving inherited ancestor or global memories when not overridden on the Matter (default true).',
        },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainMatterMemoryGetInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_matter_memory_get 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: false,
      });
      return getCaptainMatterMemory(service, { captain, subject }, parsed.data);
    },
  };

  const delegationGetTool: PluginAgentToolDefinition = {
    name: 'captain_delegation_get',
    title: 'Read Scoped Delegation Detail',
    description:
      'Read-only ACL-scoped detail for a delegation within Captain scope: goal, status, rounds, doneWhen, child/supervisor session IDs, worktree info, and untruncated visible receipt/digest/escalation with thinking/reasoning strictly stripped.',
    access: 'read',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['delegationId'],
      properties: {
        delegationId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Delegation ID belonging to a Matter in the current Captain scope.',
        },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainDelegationGetInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_delegation_get 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: false,
      });
      return getCaptainDelegation(service, { captain, subject }, parsed.data);
    },
  };

  const sessionTailTool: PluginAgentToolDefinition = {
    name: 'captain_session_tail',
    title: 'Read Visible Session Tail Turns',
    description:
      'Read-only ACL-scoped tail of the last N turns (default 3, max 10) for any session in Captain scope: complete untruncated visible user/assistant replies, turn status, and timestamps, strictly stripping thinking/reasoning drafts and tool noise.',
    access: 'read',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'Full public session ID within the current Captain scope.',
        },
        turns: {
          type: 'integer',
          minimum: 1,
          maximum: CAPTAIN_SESSION_TAIL_MAX_TURNS,
          description: `Number of recent turns to return (default ${CAPTAIN_SESSION_TAIL_DEFAULT_TURNS}, max ${CAPTAIN_SESSION_TAIL_MAX_TURNS}).`,
        },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainSessionTailInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_session_tail 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: false,
      });
      return getCaptainSessionTail(service, { captain, subject }, parsed.data);
    },
  };

  return [memoriesListTool, memoryGetTool, delegationGetTool, sessionTailTool];
}
