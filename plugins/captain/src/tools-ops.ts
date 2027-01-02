import { PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { resolveTrustedMcpCaptain } from './identity.ts';
import {
  CAPTAIN_SOURCE_KINDS,
  captainMatterOpsInputSchema,
  captainPolicyManageInputSchema,
  captainSessionDiagnoseInputSchema,
} from './schemas-ops.ts';
import type { CaptainService } from './service.ts';
import {
  diagnoseCaptainSession,
  executeCaptainMatterOps,
  manageCaptainPolicies,
} from './service-ops.ts';

export function createCaptainOpsTools(service: CaptainService): PluginAgentToolDefinition[] {
  const diagnoseTool: PluginAgentToolDefinition = {
    name: 'captain_session_diagnose',
    title: 'Diagnose Session Health & Failures',
    description:
      'Read-only ACL-scoped session diagnostic report summarizing activity, active tool, sanitized last failure, consecutive failed turns, stripped visible assistant summary (no reasoning/thinking drafts), and transcript bloat indicators.',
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
          description: 'Full public session ID to diagnose within the current Captain scope.',
        },
        turns: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'Number of recent turns to inspect (default 20).',
        },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainSessionDiagnoseInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_session_diagnose 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: false,
      });
      return diagnoseCaptainSession(service, { captain, subject }, parsed.data);
    },
  };

  const matterOpsTool: PluginAgentToolDefinition = {
    name: 'captain_matter_ops',
    title: 'Controlled Matter Recovery Operations',
    description:
      'Execute scoped Matter recovery operations: pause_retries (snooze l0_turn_failed cards with audit and 0 lead messages), notify_parent (idempotent one-way replyMode="none" takeover alert to active parent lead), or handover_lead (authorized atomic coordinator switch via Matters handover with default fail-closed quiet-window guard and optional preDistill guard; prefer preDistill="auto" for routine healthy lead hot-handovers so the outgoing lead flushes latest state to shared memory before cutover).',
    access: 'read-write',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'matterId'],
      properties: {
        action: {
          type: 'string',
          enum: ['pause_retries', 'notify_parent', 'handover_lead'],
        },
        matterId: { type: 'string', minLength: 1, maxLength: 128 },
        sessionId: { type: 'string', minLength: 1, maxLength: 200 },
        durationMinutes: { type: 'integer', minimum: 1, maximum: 10080 },
        until: { type: 'string', minLength: 1, maxLength: 64 },
        reason: { type: 'string', minLength: 1, maxLength: 500 },
        muteMatter: { type: 'boolean' },
        childSessionId: { type: 'string', minLength: 1, maxLength: 200 },
        summary: {
          type: 'string',
          minLength: 1,
          maxLength: 1000,
          description:
            'Sanitized failure summary for notify_parent, or handover summary merged with note for handover_lead.',
        },
        authorizationBasis: {
          type: 'string',
          minLength: 4,
          maxLength: 500,
          description:
            'Required for handover_lead: explicit authorization basis or circuit-breaker rationale.',
        },
        toSessionId: { type: 'string', minLength: 1, maxLength: 200 },
        fromSessionId: { type: 'string', minLength: 1, maxLength: 200 },
        createReplacement: {
          type: 'object',
          additionalProperties: false,
          properties: {
            agent: {
              type: 'string',
              minLength: 1,
              maxLength: 64,
              description:
                'Replacement runtime agent supporting Pier MCP (e.g. agy, codex, claude; omit to inherit or auto-map agy-app -> agy).',
            },
            cwd: { type: 'string', minLength: 1, maxLength: 4096 },
            deviceId: {
              type: 'string',
              minLength: 1,
              maxLength: 128,
              description: 'Target device ID; omit or pass "local" to target the local hub device.',
            },
            provider: { type: 'string', minLength: 1, maxLength: 64 },
            model: { type: 'string', minLength: 1, maxLength: 128 },
            title: { type: 'string', minLength: 1, maxLength: 160 },
            prompt: { type: 'string', minLength: 1, maxLength: 4000 },
          },
        },
        note: { type: 'string', minLength: 1, maxLength: 1500 },
        notify: { type: 'boolean' },
        askBrief: { type: 'boolean' },
        force: {
          type: 'boolean',
          description:
            'For handover_lead: emergency override to bypass the quiet-window guard or incomplete pre-handover distillation (explicitly audited in handover note and response).',
        },
        preDistill: {
          type: 'string',
          enum: ['skip', 'auto', 'request'],
          description:
            'For handover_lead: pre-handover distillation mode. Prefer "auto" for routine healthy hot-handovers (prompts outgoing lead to flush state into shared memory and waits until idle + memory updated before atomic cutover); use "request" for async 2-step distillation; default "skip".',
        },
        distillTimeoutMs: {
          type: 'integer',
          minimum: 100,
          maximum: 180000,
          description:
            'For handover_lead with preDistill="auto": bounded wait timeout in milliseconds (default 30000, max 180000).',
        },
        waitForDistill: {
          type: 'boolean',
          description:
            'For handover_lead with preDistill: whether to wait for distillation completion before cutting over (default true for "auto"; always false for "request").',
        },
        requestId: { type: 'string', minLength: 1, maxLength: 64 },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainMatterOpsInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_matter_ops 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: true,
      });
      return executeCaptainMatterOps(service, { captain, subject }, parsed.data);
    },
  };

  const policyManageTool: PluginAgentToolDefinition = {
    name: 'captain_policy_manage',
    title: 'Manage Captain Triage Policies & Watch Scope',
    description:
      'List, add, or remove Captain triage policies (digest/ignore/decision by matter/category/keyword/source_kind), mute/unmute a Matter via excludeGroupIds (never alters isolatedGroupIds), toggle standalone session proxy watching (set_standalone_watch), or mute/unmute an individual standalone session (mute_session / unmute_session).',
    access: 'read-write',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'add',
            'remove',
            'mute',
            'unmute',
            'set_standalone_watch',
            'mute_session',
            'unmute_session',
          ],
        },
        matterId: { type: 'string', minLength: 1, maxLength: 128 },
        sessionId: { type: 'string', minLength: 1, maxLength: 200 },
        enabled: { type: 'boolean' },
        includeGlobal: { type: 'boolean' },
        patternKind: {
          type: 'string',
          enum: ['matter', 'category', 'keyword', 'source_kind'],
        },
        patternValue: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: `Pattern value (when patternKind="source_kind", one of: ${CAPTAIN_SOURCE_KINDS.join(', ')}).`,
        },
        policyAction: {
          type: 'string',
          enum: ['digest', 'ignore', 'decision'],
        },
        scope: {
          type: 'string',
          enum: ['captain', 'global'],
        },
        note: { type: 'string', minLength: 1, maxLength: 500 },
        policyId: { type: 'string', minLength: 1, maxLength: 128 },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainPolicyManageInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_policy_manage 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: true,
      });
      return manageCaptainPolicies(service, { captain, subject }, parsed.data);
    },
  };

  return [diagnoseTool, matterOpsTool, policyManageTool];
}
