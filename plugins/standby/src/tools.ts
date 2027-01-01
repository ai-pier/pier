import { z } from 'zod';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { buildStandbyStatusPath } from './client.ts';
import { standbyReturnInputSchema, standbySwitchInputSchema } from './model.ts';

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

const statusArgsSchema = z.strictObject({
  sessionId: z.string().min(1).max(200).optional().describe('Optional session ID filter.'),
  matterId: z.string().min(1).max(200).optional().describe('Optional matter ID filter.'),
  limit: z.number().int().min(1).max(100).optional().describe('Maximum items to return.'),
});

export const standbyTools: readonly PluginAgentToolDefinition[] = [
  {
    name: 'standby_status',
    title: 'Standby Status',
    description:
      'Inspect Auto Standby policy, active standby duties, candidate availability, and recent handover audit events.',
    access: 'read',
    annotations: readOnlyAnnotations,
    inputSchema: z.toJSONSchema(statusArgsSchema) as Record<string, unknown>,
    async handler(args, ctx) {
      const parsed = statusArgsSchema.parse(args);
      const [status, candidates] = await Promise.all([
        ctx.request({ method: 'GET', url: buildStandbyStatusPath(parsed) }),
        ctx.request({ method: 'GET', url: '/api/plugins/standby/candidates' }),
      ]);
      const candidateList = (candidates as { candidates?: unknown[] }).candidates ?? [];
      return { ...status, candidates: candidateList };
    },
  },
  {
    name: 'standby_switch',
    title: 'Standby Switch Channel',
    description:
      'Manually switch an active session or matter coordinator to a chosen backup standby candidate or explicit channel.',
    access: 'read-write',
    annotations: writeAnnotations,
    inputSchema: z.toJSONSchema(standbySwitchInputSchema) as Record<string, unknown>,
    async handler(args, ctx) {
      const parsed = standbySwitchInputSchema.parse(args);
      return ctx.request({
        method: 'POST',
        url: '/api/plugins/standby/switch',
        payload: parsed,
      });
    },
  },
  {
    name: 'standby_return',
    title: 'Standby Return to Origin',
    description:
      'Atomically return an active standby duty back to its original channel once recovered or requested.',
    access: 'read-write',
    annotations: writeAnnotations,
    inputSchema: z.toJSONSchema(standbyReturnInputSchema) as Record<string, unknown>,
    async handler(args, ctx) {
      const parsed = standbyReturnInputSchema.parse(args);
      return ctx.request({
        method: 'POST',
        url: '/api/plugins/standby/return',
        payload: parsed,
      });
    },
  },
];
