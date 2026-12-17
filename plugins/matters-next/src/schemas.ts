import { z } from 'zod';
import { agentIdPattern, pierMcpAccessModes, providerIdPattern } from '@ai-pier/core';

const text = (limit: number) => z.string().trim().min(1).max(limit);
export const idSchema = text(200);
export const memoryKeySchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const role = z.enum(['member', 'coordinator']);

export const createMatterSchema = z.strictObject({
  title: text(120),
  summary: z.string().max(2000).optional(),
  parentId: idSchema.nullable().optional(),
});
export const updateMatterSchema = createMatterSchema.partial().extend({
  status: z.enum(['active', 'archived']).optional(),
});

export const memorySchema = z.strictObject({
  title: text(120),
  content: z.string().max(16_000).regex(/\S/),
  updatedBy: idSchema.optional(),
});
export const assignSchema = z.strictObject({
  matterId: idSchema,
  role: role.optional(),
  contextMode: z.enum(['organize', 'collaborate']).optional(),
});
export const noteSchema = z.strictObject({
  summary: z.string().max(500).nullable().optional(),
  tags: z.array(text(40)).max(8).optional(),
  workState: z.enum(['active', 'done', 'archived']).optional(),
  indexedBy: idSchema.optional(),
});

const launch = {
  agent: z.string().regex(agentIdPattern).optional(),
  cwd: text(4096).optional(),
  deviceId: idSchema.optional(),
  settings: z
    .strictObject({
      provider: z.string().regex(providerIdPattern).optional(),
      model: text(128).optional(),
      effort: text(32).optional(),
      permissionMode: text(64).optional(),
    })
    .optional(),
  pierMcp: z.enum(pierMcpAccessModes).optional(),
  requestId: z.uuid().optional(),
  prompt: text(64_000).optional(),
};
export const bootstrapSchema = createMatterSchema
  .extend({
    ...launch,
    coordinatorSessionId: idSchema.optional(),
    initialMemory: memorySchema
      .partial({ title: true })
      .extend({
        key: memoryKeySchema.optional(),
      })
      .optional(),
  })
  .refine((args) => !args.prompt || (!args.coordinatorSessionId && args.agent && args.cwd), {
    message: '启动新主控需要 agent 和 cwd，且不能同时指定已有主控。',
  });

const task = {
  matterId: idSchema,
  supervisorSessionId: idSchema,
  goal: text(1000),
  acceptanceCriteria: z.string().max(2000).optional(),
  maxAutoRounds: z.int().min(0).max(10).optional(),
};
export const createDelegationSchema = z.strictObject({
  ...task,
  childSessionId: idSchema,
});
export const dispatchSchema = z
  .strictObject({
    ...task,
    ...launch,
    text: text(64_000).optional(),
    childRole: role.optional(),
    mode: z.enum(['work', 'review', 'plan']).optional(),
    worktree: z.enum(['auto', 'create', 'none']).optional(),
    baseBranch: text(256).optional(),
  })
  .refine((args) => !args.prompt || !args.text, { message: 'prompt 和 text 只需提供一个。' });

const escalation = {
  callerSessionId: idSchema.optional(),
  options: z.array(text(200)).max(6).optional(),
};
export const escalateSchema = z.strictObject({
  ...escalation,
  reason: text(1000),
});
export const reviewSchema = z.strictObject({
  ...escalation,
  reviewRev: z.int().nonnegative(),
  decision: z.enum(['accept', 'revise', 'escalate']),
  summary: text(2000),
  findings: z
    .array(
      z.strictObject({
        level: z.enum(['blocking', 'suggestion']),
        title: z.string().trim().max(500),
        location: z.string().trim().max(1000).optional(),
        triggerPath: z.string().trim().max(2000),
        fix: z.string().trim().max(2000),
      }),
    )
    .optional(),
  revisionMessage: text(8000).optional(),
});
export const cleanupSchema = z.strictObject({ targetBranch: text(256).optional() });
