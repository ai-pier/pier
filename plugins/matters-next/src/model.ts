import { z } from 'zod';
import { agentIdPattern, PierError, type Activity } from '@ai-pier/core';
import {
  assignSchema,
  type bootstrapSchema,
  createDelegationSchema,
  createMatterSchema,
  idSchema,
  matterLimits,
  type noteSchema,
  type reviewSchema,
} from './schemas.ts';

export { matterLimits };

const profile = z.strictObject({
  agent: z.string().regex(agentIdPattern).optional(),
  model: z.string().trim().min(1).max(128).optional(),
  effort: z.string().trim().min(1).max(32).optional(),
});
export const settingsSchema = z.strictObject({
  autoGroupEnabled: z.boolean(),
  autoGroupGranularity: z.enum(['project', 'requirement']),
  dispatchProfiles: z.strictObject({
    work: profile.optional(),
    review: profile.optional(),
    plan: profile.optional(),
  }),
});
export type MatterSettings = z.infer<typeof settingsSchema>;
export type DispatchMode = keyof MatterSettings['dispatchProfiles'];
export type Review = z.infer<typeof reviewSchema>;
export type ReviewRecord = Review & { round: number; createdAt: string };
export type CreateDelegation = z.infer<typeof createDelegationSchema>;
export type BootstrapMatterInput = z.infer<typeof bootstrapSchema>;
export type Note = z.infer<typeof noteSchema>;
export type Assignment = z.infer<typeof assignSchema>;
export const creationSchema = assignSchema
  .extend({
    supervisorSessionId: idSchema.optional(),
    ...createDelegationSchema
      .pick({ goal: true, acceptanceCriteria: true, maxAutoRounds: true })
      .partial().shape,
  })
  .refine((x) => !x.supervisorSessionId || (x.goal && x.contextMode !== 'organize'), {
    message: '托管对话必须填写目标并开启协作。',
  });
export type Creation = z.infer<typeof creationSchema>;

export const routeSchema = z
  .strictObject({
    decision: z.enum([
      'create_matter',
      'join_as_coordinator',
      'delegate_to_coordinator',
      'duplicate_in_progress',
      'suggest_only',
      'standalone',
    ]),
    matterId: idSchema.optional(),
    matterIds: z.array(idSchema).max(10).optional(),
    targetSupervisorId: idSchema.optional(),
    duplicateSessionId: idSchema.optional(),
    title: createMatterSchema.shape.title.optional(),
    goal: createDelegationSchema.shape.goal.optional(),
    acceptanceCriteria: createDelegationSchema.shape.acceptanceCriteria,
    reason: z.string().trim().max(300).optional(),
    projectPaths: z.array(z.string().trim().min(1).max(4096)).max(16).optional(),
  })
  .refine((r) => {
    switch (r.decision) {
      case 'create_matter':
        return !!r.title && !r.matterId;
      case 'join_as_coordinator':
        return !!r.matterId;
      case 'delegate_to_coordinator':
        return !!(r.matterId && r.targetSupervisorId && r.goal);
      case 'duplicate_in_progress':
        return !!r.duplicateSessionId;
      case 'suggest_only':
      case 'standalone':
        return true;
    }
  }, '缺少归组决定对应的目标、事项或会话。');
export type Route = z.infer<typeof routeSchema>;

export interface Matter {
  id: string;
  title: string;
  summary: string;
  parentId: string | null;
  status: 'active' | 'archived';
  createdAt: string;
  updatedAt: string;
}
export interface Binding extends Note {
  sessionId: string;
  matterId: string;
  role: 'member' | 'coordinator';
  contextMode: 'organize' | 'collaborate';
  workState: 'active' | 'done' | 'archived';
  indexedAt?: string;
  indexedSessionUpdatedAt?: string;
  introducedRequestId?: string;
}
export interface Delegation extends CreateDelegation {
  id: string;
  status:
    | 'active'
    | 'waiting-approval'
    | 'reviewing'
    | 'needs-human'
    | 'paused-by-human'
    | 'completed'
    | 'cancelled';
  autoRounds: number;
  maxAutoRounds: number;
  inputRev: number;
  resultRev: number;
  resultTurnId?: string;
  reviewedResultRev: number;
  reviewedResultTurnId?: string;
  reviewRev: number;
  pendingCallback: boolean;
  callbackRequestId?: string;
  callbackKind?: 'review' | 'revise';
  lastChildActivity?: Activity['state'];
  lastSummary?: string;
  escalation?: {
    escalationRevision?: number;
    reason: string;
    options?: string[];
    remainingBlocking?: Review['findings'];
  };
  dispatchMode: DispatchMode;
  cwd: string;
  deviceId?: string;
  worktreeManaged: boolean;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeRepoRoot?: string;
  worktreeBaseBranch?: string;
  worktreeBaseCommit?: string;
  createdAt: string;
  updatedAt: string;
}

export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new PierError(
      issue.path.includes('findings') ? 'invalid_review_findings' : 'invalid_request',
      [issue.path.join('.'), issue.message].filter(Boolean).join(' '),
    );
  }
  return result.data;
}

export function collaborationPrompt(text: string, context: Creation, mode: DispatchMode = 'work') {
  const { role = 'member', supervisorSessionId, goal, acceptanceCriteria } = context;
  if (
    context.contextMode === 'organize' ||
    (!context.contextMode && !supervisorSessionId && role === 'member')
  )
    return text;
  const lines = [
    'matter=' + context.matterId + ' | role=' + role,
    supervisorSessionId && 'supervisor=' + supervisorSessionId,
    goal && 'goal=' + goal,
    acceptanceCriteria && 'acceptance=' + acceptanceCriteria,
    mode === 'plan' &&
      '只读盲出方案。只依据用户原始诉求和代码基线独立推导，不参考主控草稿、倾向或其他方案。',
    mode === 'review' && '只读审查。核查事实和触发路径，区分阻断项和可选建议，不修改代码。',
    role === 'coordinator'
      ? '主控负责统筹和独立验收。先用 matter_context 查重，独立交付必须用 matter_dispatch 派正式子会话；在非 Git 父目录派发改代码任务时显式指定具体子仓库 cwd，跨多仓按仓库分派隔离。用户已开的托管对话就是执行者，勿重复派发。用户插话不等于接管。用 matter_delegate 携当前 reviewRev 显式验收，有可复现阻断项才打回。'
      : '你是执行者。按目标交付并提供验证证据。遇到需用户决策的阻塞，用 matter_escalate 说明原因和选项。',
  ];
  return text + '\n\n<pier-matter>\n' + lines.filter(Boolean).join('\n') + '\n</pier-matter>';
}
