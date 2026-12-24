import { z } from 'zod';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { buildSuccessionProposalsPath } from './client.ts';

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const statusSchema = z.strictObject({
  sessionId: z.string().min(1).max(200).optional().describe('Optional session ID filter.'),
  groupId: z.string().min(1).max(200).optional().describe('Optional group/matter ID filter.'),
  status: z
    .string()
    .min(1)
    .max(120)
    .optional()
    .describe('Optional comma-separated proposal statuses.'),
});

const triggerSchema = z.strictObject({
  sessionId: z
    .string()
    .min(1)
    .max(200)
    .describe('Active coordinator session ID to retire and succeed.'),
  groupId: z.string().min(1).max(200).optional().describe('Optional group/matter ID.'),
  note: z.string().max(2000).optional().describe('Optional handover note for the successor.'),
  distillBeforeCutover: z
    .boolean()
    .optional()
    .describe('Whether to run bounded pre-retirement memory distillation (defaults to policy).'),
});

const snoozeSchema = z.strictObject({
  proposalId: z.string().min(1).max(128).describe('Succession proposal ID to snooze.'),
  minutes: z
    .number()
    .int()
    .min(5)
    .max(10_080)
    .optional()
    .describe('Snooze duration in minutes (default 240).'),
});

export const successionTools: readonly PluginAgentToolDefinition[] = [
  {
    name: 'succession_status',
    title: 'Succession Status',
    description:
      'Inspect coordinator auto-retirement policy, active retirement proposals, and retired-session redirect status.',
    access: 'read',
    annotations: readOnlyAnnotations,
    inputSchema: z.toJSONSchema(statusSchema) as Record<string, unknown>,
    async handler(args, ctx) {
      const parsed = statusSchema.parse(args);
      const [policyRes, proposalsRes] = await Promise.all([
        ctx.request({ method: 'GET', url: '/api/plugins/succession/policy' }),
        ctx.request({ method: 'GET', url: buildSuccessionProposalsPath(parsed) }),
      ]);
      return { ...policyRes, ...proposalsRes };
    },
  },
  {
    name: 'succession_trigger',
    title: 'Trigger Coordinator Succession',
    description:
      'Proactively retire an active coordinator session and atomically cut over to a fresh next-generation successor.',
    access: 'read-write',
    annotations: writeAnnotations,
    inputSchema: z.toJSONSchema(triggerSchema) as Record<string, unknown>,
    async handler(args, ctx) {
      const parsed = triggerSchema.parse(args);
      const payload = {
        ...(parsed.groupId && { groupId: parsed.groupId }),
        ...(parsed.note && { note: parsed.note }),
        ...(parsed.distillBeforeCutover !== undefined && {
          distillBeforeCutover: parsed.distillBeforeCutover,
        }),
      };
      return ctx.request({
        method: 'POST',
        url: `/api/plugins/succession/sessions/${encodeURIComponent(parsed.sessionId)}/trigger`,
        payload,
      });
    },
  },
  {
    name: 'succession_snooze',
    title: 'Snooze Succession Proposal',
    description: 'Postpone a pending coordinator retirement proposal by the requested minutes.',
    access: 'read-write',
    annotations: writeAnnotations,
    inputSchema: z.toJSONSchema(snoozeSchema) as Record<string, unknown>,
    async handler(args, ctx) {
      const parsed = snoozeSchema.parse(args);
      return ctx.request({
        method: 'POST',
        url: `/api/plugins/succession/proposals/${encodeURIComponent(parsed.proposalId)}/snooze`,
        payload: parsed.minutes !== undefined ? { minutes: parsed.minutes } : {},
      });
    },
  },
];
