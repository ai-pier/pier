import { z } from 'zod';
import { PierError, agentIdPattern, pierMcpAccessModes } from '@ai-pier/core';
import {
  routingBudgetSchema,
  routingNeeds,
  routingRiskLevels,
  routingRoleSchema,
} from '@ai-pier/core/routing';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { dispatchContextRefsSchema } from './context-pack.ts';
import { doneWhenInputArraySchema } from './done-when.ts';
import { stallWatchdogLimits } from './stall-watchdog.ts';
import { dispatchModes, worktreePolicies, matterLimits, matterSessionRoles } from './model.ts';

const settingsSchema = z
  .object({
    model: z.string().min(1).max(128).optional(),
    effort: z.string().min(1).max(32).optional(),
    permissionMode: z.string().min(1).max(64).optional(),
    provider: z.string().min(1).max(64).optional(),
  })
  .strict();

export const matterDispatchInputSchema = z.strictObject({
  mode: z.enum(dispatchModes).optional(),
  targetDelegationId: z.string().min(1).max(128).optional().describe('review 关联源托管单'),
  worktree: z.enum(worktreePolicies).optional(),
  branch: z.string().min(1).max(128).optional(),
  baseBranch: z.string().min(1).max(256).optional(),
  matterId: z.string().min(1).max(128),
  supervisorSessionId: z.string().min(1).max(200).optional(),
  delegate: z.boolean().optional(),
  agent: z.string().regex(agentIdPattern).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  text: z.string().min(1).max(64_000),
  goal: z.string().min(1).max(matterLimits.goalChars),
  acceptanceCriteria: z.string().max(matterLimits.acceptanceChars).optional(),
  doneWhen: doneWhenInputArraySchema.optional(),
  stallTimeoutMs: z.number().int().min(0).max(stallWatchdogLimits.maxTimeoutMs).optional(),
  childRole: z.enum(matterSessionRoles).default('member'),
  role: routingRoleSchema.optional(),
  risk: z.enum(routingRiskLevels).optional(),
  needs: z.array(z.enum(routingNeeds)).max(8).optional(),
  budget: routingBudgetSchema.optional(),
  useContextPack: z.boolean().optional(),
  contextRefs: dispatchContextRefsSchema.optional(),
  deviceId: z.string().min(1).max(128).optional(),
  settings: settingsSchema.optional(),
  pierMcp: z.enum(pierMcpAccessModes).optional(),
  maxAutoRounds: z.number().int().min(0).max(matterLimits.maxAutoRounds).optional(),
  requestId: z.uuid().optional(),
});

export const matterDispatchTool: PluginAgentToolDefinition = {
  name: 'matter_dispatch',
  title: '派发事项子会话',
  description:
    '按用户偏好优先用 session_send 续聊、matter_assign 归组，确需新开再用 matter_dispatch；改派传 contextRefs.sessionIds。',
  access: 'read-write',
  exposure: 'eager',
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  inputSchema: z.toJSONSchema(matterDispatchInputSchema, { target: 'draft-7', io: 'input' }),
  handler(args, ctx) {
    const parsed = matterDispatchInputSchema.safeParse(args);
    if (!parsed.success) {
      throw new PierError('invalid_request', 'Invalid tool arguments', 400);
    }
    return ctx.request({ method: 'POST', url: '/api/matters/dispatch', payload: parsed.data });
  },
};
