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
  mode: z
    .enum(dispatchModes)
    .optional()
    .describe('work 执行（默认），plan 只读出方案，review 只读审查。'),
  targetDelegationId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('仅 review 可关联同事项同主控的执行或方案单，自动附上改动或方案。'),
  worktree: z
    .enum(worktreePolicies)
    .optional()
    .describe(
      '领航主控派发本机可写任务时默认 auto 自动隔离，其余默认 none 复用目录。create 要求新建 Git 工作副本。',
    ),
  branch: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      '新建工作副本的语义分支名（建议如 feat/table-batch-import、fix/doorgod-500；服务端统一加 pier/ 前缀，不撞名时不带哈希，撞名自动补短哈希；省略则由 goal 与哈希生成）。',
    ),
  baseBranch: z.string().min(1).max(256).optional().describe('新建工作副本的基线分支。'),
  matterId: z.string().min(1).max(128).describe('目标事项（或子事项）ID。'),
  supervisorSessionId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('回调主控会话的完整 ID（省略时自动绑定当前事项唯一主控；多主控时必填）。'),
  delegate: z
    .boolean()
    .optional()
    .describe('默认 true 自动建立托管与完成回调；显式传 false 可跳过托管。'),
  agent: z.string().regex(agentIdPattern).optional().describe('默认继承主控运行时。'),
  cwd: z.string().min(1).max(4096).optional().describe('默认继承主控工作目录。'),
  text: z.string().min(1).max(64_000).describe('发给子会话的首条任务指令。'),
  goal: z.string().min(1).max(matterLimits.goalChars).describe('任务目标一句话摘要。'),
  acceptanceCriteria: z
    .string()
    .max(matterLimits.acceptanceChars)
    .optional()
    .describe('验收标准，供完成后核对。'),
  doneWhen: doneWhenInputArraySchema
    .optional()
    .describe('可选结构化验收清单（字符串数组，最多 20 条，供主控逐条核销与留证）。'),
  stallTimeoutMs: z
    .number()
    .int()
    .min(0)
    .max(stallWatchdogLimits.maxTimeoutMs)
    .optional()
    .describe('可选无进展卡死巡检超时（毫秒，0 显式关闭，省略则继承事项默认策略）。'),
  childRole: z
    .enum(matterSessionRoles)
    .default('member')
    .describe('子会话角色：普通执行者用 member，下级分线主控用 coordinator（支持无限递归托管）。'),
  role: routingRoleSchema
    .optional()
    .describe(
      '可选路由任务角色（如 work/review/debug/research/architecture/plan/triage/fast/visual），省略时使用 mode（默认 work）。',
    ),
  risk: z.enum(routingRiskLevels).optional().describe('可选任务风险等级：low / medium / high。'),
  needs: z
    .array(z.enum(routingNeeds))
    .max(8)
    .optional()
    .describe('可选能力需求列表（如 ["images"]）。'),
  budget: routingBudgetSchema
    .optional()
    .describe('可选配额预算约束（weeklyReservePercent / requireFreshQuota / allowLongRun）。'),
  useContextPack: z
    .boolean()
    .optional()
    .describe('是否自动注入匹配 role -> default 的事项约束包（默认 true，零配置零开销）。'),
  contextRefs: dispatchContextRefsSchema
    .optional()
    .describe(
      '可选只读上下文引用（当前事项 memoryKeys 与同事项 sessionIds 的已登记 note/receipt）。',
    ),
  deviceId: z.string().min(1).max(128).optional().describe('默认继承主控设备。'),
  settings: settingsSchema.optional(),
  pierMcp: z.enum(pierMcpAccessModes).optional(),
  maxAutoRounds: z.number().int().min(0).max(matterLimits.maxAutoRounds).optional(),
  requestId: z
    .uuid()
    .optional()
    .describe(
      '可选幂等请求 ID；首次派发请省略由服务端自动生成真随机 UUID，禁止手写占位 UUID，仅超时重试同一操作时复传原值。',
    ),
});

export const matterDispatchTool: PluginAgentToolDefinition = {
  name: 'matter_dispatch',
  title: '非阻塞派发事项子会话（支持多层递归托管）',
  description:
    '按用户偏好和上下文选择。先查重，仅复用健康且原通道可用的会话用 session_send 接力（组外先 matter_assign）；若旧会话因通道移除、模型不兼容、额度耗尽或鉴权失效而失败，停止向原会话续发 session_send，改用健康通道 matter_dispatch 新建子会话并通过 contextRefs.sessionIds 引用原进展（失败原因不明先 session_read 核实）。默认继承主控配置，支持 role/risk/needs/budget 路由透传与只读 contextRefs，childRole 可设 coordinator，完成后回调验收。',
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
