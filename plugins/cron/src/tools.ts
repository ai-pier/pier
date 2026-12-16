import { z } from 'zod';
import { agentIdPattern, PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import {
  buildCronJobPath,
  buildCronJobsPath,
  buildCronRunPath,
  buildCronRunsPath,
} from './client.ts';
import { cronKinds, cronLimits, cronMisfirePolicies, cronTargetModes } from './model.ts';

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

const idField = z.string().min(1).max(128).describe('Cron job ID.');

const inputs = {
  cron_list: z.strictObject({
    enabled: z.boolean().optional().describe('Filter by enabled state (true/false).'),
    sessionId: z
      .string()
      .min(1)
      .max(cronLimits.maxSessionIdChars)
      .optional()
      .describe('Filter by target session ID.'),
    kind: z.enum(cronKinds).optional().describe('Filter by schedule kind: "cron" or "once".'),
  }),
  cron_upsert: z.strictObject({
    id: idField
      .optional()
      .describe('Optional existing job ID to update; omit to create a new job.'),
    name: z
      .string()
      .min(1)
      .max(cronLimits.maxNameChars)
      .optional()
      .describe('Short descriptive job name (required when creating).'),
    enabled: z.boolean().optional().describe('Whether the schedule is active (default true).'),
    kind: z
      .enum(cronKinds)
      .optional()
      .describe('Schedule kind: "cron" (recurring 5-field) or "once" (one-shot ISO timestamp).'),
    cron: z
      .string()
      .min(1)
      .max(cronLimits.maxCronExprChars)
      .nullable()
      .optional()
      .describe('5-field Cron expression: "minute hour dom month dow" (when kind is "cron").'),
    runAt: z
      .string()
      .min(1)
      .max(64)
      .nullable()
      .optional()
      .describe('ISO 8601 timestamp with timezone (when kind is "once").'),
    timezone: z
      .string()
      .min(1)
      .max(cronLimits.maxTimezoneChars)
      .optional()
      .describe('Optional IANA timezone (e.g. "UTC", "Asia/Shanghai", "America/New_York").'),
    targetMode: z
      .enum(cronTargetModes)
      .optional()
      .describe('Dispatch target: "existing-session" or "new-session".'),
    sessionId: z
      .string()
      .min(1)
      .max(cronLimits.maxSessionIdChars)
      .nullable()
      .optional()
      .describe('Target Pier session ID (required for "existing-session").'),
    agent: z
      .string()
      .regex(agentIdPattern)
      .nullable()
      .optional()
      .describe('Target runtime agent ID (required for "new-session").'),
    cwd: z
      .string()
      .min(1)
      .max(cronLimits.maxCwdChars)
      .nullable()
      .optional()
      .describe('Absolute working directory path (required for "new-session").'),
    deviceId: z
      .string()
      .min(1)
      .max(cronLimits.maxDeviceIdChars)
      .nullable()
      .optional()
      .describe('Optional device ID for "new-session".'),
    prompt: z
      .string()
      .min(1)
      .max(cronLimits.maxPromptChars)
      .optional()
      .describe('Prompt message delivered on each trigger (required when creating).'),
    permissionMode: z
      .string()
      .min(1)
      .max(cronLimits.maxPermissionModeChars)
      .nullable()
      .optional()
      .describe('Optional non-elevated permission mode for "new-session".'),
    maxRuns: z
      .number()
      .int()
      .min(1)
      .max(cronLimits.maxRunsValue)
      .nullable()
      .optional()
      .describe('Optional run count ceiling after which the job disables automatically.'),
    misfirePolicy: z
      .enum(cronMisfirePolicies)
      .optional()
      .describe(
        'Policy when a trigger window is missed after sleep/restart: "skip" or "run-once".',
      ),
  }),
  cron_toggle: z.strictObject({
    id: idField,
    enabled: z.boolean().describe('Set true to resume or false to pause the scheduled job.'),
  }),
  cron_run: z.strictObject({
    id: idField,
  }),
  cron_history: z.strictObject({
    id: idField,
    limit: z
      .number()
      .int()
      .min(1)
      .max(cronLimits.maxRunsRetainedPerJob)
      .optional()
      .describe('Maximum recent runs to return (1-50, default 20).'),
  }),
  cron_remove: z.strictObject({
    id: idField,
  }),
};

type ToolName = keyof typeof inputs;

const metadata: Record<
  ToolName,
  {
    title: string;
    description: string;
    access: 'read' | 'read-write';
    annotations: NonNullable<PluginAgentToolDefinition['annotations']>;
  }
> = {
  cron_list: {
    title: 'List Scheduled Cron Jobs',
    description:
      'List AI Pier scheduled cron and one-shot automation jobs with next run time, target, and latest status.',
    access: 'read',
    annotations: { ...readOnlyAnnotations },
  },
  cron_upsert: {
    title: 'Create or Update Cron Job',
    description:
      'Create a new scheduled automation job (omit id) or update an existing one (provide id) using a 5-field Cron expression or one-shot ISO timestamp.',
    access: 'read-write',
    annotations: { ...writeAnnotations },
  },
  cron_toggle: {
    title: 'Pause or Resume Cron Job',
    description: 'Enable or pause an existing scheduled cron job without modifying its schedule.',
    access: 'read-write',
    annotations: { ...writeAnnotations, idempotentHint: true },
  },
  cron_run: {
    title: 'Trigger Cron Job Immediately',
    description:
      'Run a scheduled cron job immediately (manual trigger) and record its execution result in history.',
    access: 'read-write',
    annotations: { ...writeAnnotations },
  },
  cron_history: {
    title: 'Read Cron Job Run History',
    description:
      'Read up to the 50 most recent execution records (status, duration, sessionId, error) for a cron job.',
    access: 'read',
    annotations: { ...readOnlyAnnotations },
  },
  cron_remove: {
    title: 'Delete Cron Job',
    description: 'Permanently delete a scheduled cron job and its run history.',
    access: 'read-write',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
};

export const cronTools: PluginAgentToolDefinition[] = (Object.keys(inputs) as ToolName[]).map(
  (name) => {
    const schema = inputs[name];
    const info = metadata[name];
    return {
      name,
      title: info.title,
      description: info.description,
      access: info.access,
      annotations: info.annotations,
      inputSchema: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }),
      handler(args, ctx) {
        const parsed = schema.safeParse(args);
        if (!parsed.success) {
          throw new PierError('invalid_request', 'Invalid cron tool arguments.', 400);
        }

        if (name === 'cron_list') {
          const data = parsed.data as z.infer<typeof inputs.cron_list>;
          return ctx.request({ method: 'GET', url: buildCronJobsPath(data) });
        }

        if (name === 'cron_upsert') {
          const data = parsed.data as z.infer<typeof inputs.cron_upsert>;
          const { id, ...body } = data;
          if (id) {
            return ctx.request({
              method: 'PATCH',
              url: buildCronJobPath(id),
              payload: body,
            });
          }
          if (!body.name || !body.kind || !body.targetMode || !body.prompt) {
            throw new PierError(
              'invalid_request',
              'Creating a cron job requires name, kind, targetMode, and prompt.',
              400,
            );
          }
          return ctx.request({
            method: 'POST',
            url: '/api/plugins/cron/jobs',
            payload: body,
          });
        }

        if (name === 'cron_toggle') {
          const data = parsed.data as z.infer<typeof inputs.cron_toggle>;
          return ctx.request({
            method: 'PATCH',
            url: buildCronJobPath(data.id),
            payload: { enabled: data.enabled },
          });
        }

        if (name === 'cron_run') {
          const data = parsed.data as z.infer<typeof inputs.cron_run>;
          return ctx.request({
            method: 'POST',
            url: buildCronRunPath(data.id),
          });
        }

        if (name === 'cron_history') {
          const data = parsed.data as z.infer<typeof inputs.cron_history>;
          return ctx.request({
            method: 'GET',
            url: buildCronRunsPath(data.id, data.limit),
          });
        }

        const data = parsed.data as z.infer<typeof inputs.cron_remove>;
        return ctx.request({
          method: 'DELETE',
          url: buildCronJobPath(data.id),
        });
      },
    };
  },
);
