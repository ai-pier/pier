import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { contextPacksPatchSchema } from './context-pack.ts';
import { stallWatchdogLimits } from './stall-watchdog.ts';
import {
  delegationStatuses,
  matterDefaultPermissionModes,
  matterLimits,
  matterMemoryKeyPattern,
  matterStatuses,
} from './model.ts';

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const policyInputSchema = z
  .strictObject({
    defaultMaxAutoRounds: z.number().int().min(0).max(matterLimits.maxAutoRounds).optional(),
    autoWakeSupervisors: z.boolean().optional(),
    defaultPermissionMode: z.enum(matterDefaultPermissionModes).nullable().optional(),
    callbackBatchWindowMs: z
      .number()
      .int()
      .min(0)
      .max(matterLimits.maxCallbackBatchWindowMs)
      .nullable()
      .optional()
      .describe('并行回调短窗合批毫秒数（0-60000，默认 0 不等待）。'),
    defaultStallTimeoutMs: z
      .number()
      .int()
      .min(0)
      .max(stallWatchdogLimits.maxTimeoutMs)
      .nullable()
      .optional()
      .describe('事项默认子任务无进展卡死巡检超时（毫秒，0 或 null 表示关闭）。'),
    stallEscalationAlerts: z
      .number()
      .int()
      .min(0)
      .max(stallWatchdogLimits.maxEscalationAlerts)
      .nullable()
      .optional()
      .describe('无进展巡检连续告警多少次后自动升入人工待介入（默认 2，0 表示仅提醒不自动升级）。'),
  })
  .optional();

const matterUpdateInputSchema = z.strictObject({
  matterId: z.string().min(1).max(128).describe('要更新的事项 ID。'),
  title: z.string().min(1).max(matterLimits.titleChars).optional().describe('新的事项标题。'),
  parentId: z
    .string()
    .min(1)
    .max(128)
    .nullable()
    .optional()
    .describe('新的上级事项 ID（传 null 移回顶层根事项）。'),
  summary: z
    .string()
    .max(matterLimits.summaryChars)
    .optional()
    .describe('新的事项背景与目标说明。'),
  status: z
    .enum(matterStatuses)
    .optional()
    .describe('事项状态：active（活跃）或 archived（归档）。'),
  scopeKey: z
    .string()
    .min(1)
    .max(128)
    .nullable()
    .optional()
    .describe('可选作用域键，传 null 清除。'),
  policy: policyInputSchema,
  contextPacks: contextPacksPatchSchema
    .nullable()
    .optional()
    .describe('可选事项级公共派发约束包增量更新（值为 null 删除单个角色，整体 null 清空）。'),
});

const matterUnassignInputSchema = z.strictObject({
  matterId: z.uuid().optional(),
  sessionId: z.string().min(1).max(200).describe('要移出事项的完整会话 ID。'),
  cancelDelegations: z
    .boolean()
    .default(true)
    .describe('是否级联取消原事项下该会话未完结的托管单（默认 true；传 false 保留）。'),
});

const matterDelegationsInputSchema = z.strictObject({
  matterId: z.string().min(1).max(128).optional().describe('可选按事项 ID 筛选托管单。'),
  status: z
    .array(z.enum(delegationStatuses))
    .optional()
    .describe('可选按托管状态列表筛选（如 ["active", "needs-human"]）。'),
  supervisorSessionId: z.string().min(1).max(200).optional().describe('可选按主控会话 ID 筛选。'),
  childSessionId: z.string().min(1).max(200).optional().describe('可选按子会话 ID 筛选。'),
  onlyOpen: z
    .boolean()
    .optional()
    .describe('设为 true 时仅返回未完结（非 completed / cancelled）的托管单。'),
});

const matterMemoryUpsertInputSchema = z.strictObject({
  matterId: z.string().min(1).max(128).describe('要写入记忆的事项 ID。'),
  key: z
    .string()
    .regex(matterMemoryKeyPattern)
    .describe('记忆主题键（小写字母/数字/._-，如 architecture、decisions、status）。'),
  title: z.string().min(1).max(matterLimits.memoryTitleChars).describe('记忆标题。'),
  content: z.string().min(1).max(matterLimits.memoryContentChars).describe('Markdown 记忆正文。'),
  updatedBy: z.string().max(200).optional().describe('更新者标识（如当前会话 ID）。'),
});

const matterMemoryDeleteInputSchema = z.strictObject({
  matterId: z.string().min(1).max(128).describe('事项 ID。'),
  key: z.string().regex(matterMemoryKeyPattern).describe('要删除的记忆主题键。'),
});

export const matterManagementTools: PluginAgentToolDefinition[] = [
  {
    name: 'matter_update',
    title: '更新事项标题、状态、层级或策略',
    description:
      '更新已有事项的标题（title）、状态（status: active/archived）、上级事项（parentId）、背景摘要（summary）、策略（policy）或派发约束包（contextPacks）。',
    access: 'read-write',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: z.toJSONSchema(matterUpdateInputSchema, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = matterUpdateInputSchema.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      const { matterId, ...payload } = parsed.data;
      if (Object.keys(payload).length === 0) {
        throw new PierError(
          'invalid_request',
          '请至少提供一个要更新的事项字段（title / status / parentId / summary / policy / contextPacks）。',
          400,
        );
      }
      return ctx.request({
        method: 'PATCH',
        url: '/api/matters/' + encodeURIComponent(matterId),
        payload,
      });
    },
  },
  {
    name: 'matter_unassign',
    title: '解除会话与指定事项的关联',
    description:
      '关联多个事项时需要指定 matterId。默认取消该事项下未完成的托管任务，传 cancelDelegations=false 可保留。',
    access: 'read-write',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: z.toJSONSchema(matterUnassignInputSchema, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = matterUnassignInputSchema.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      const params = new URLSearchParams();
      if (parsed.data.matterId) params.set('matterId', parsed.data.matterId);
      if (parsed.data.cancelDelegations === false) params.set('cancelDelegations', '0');
      const query = params.size ? '?' + params : '';
      return ctx.request({
        method: 'DELETE',
        url: '/api/matters/sessions/' + encodeURIComponent(parsed.data.sessionId) + query,
      });
    },
  },
  {
    name: 'matter_delegations',
    title: '查询事项托管单列表',
    description:
      '只读查询托管单列表，支持按 matterId、status、supervisorSessionId、childSessionId 或 onlyOpen（仅未完结）筛选。',
    access: 'read',
    exposure: 'eager',
    annotations: readOnly,
    inputSchema: z.toJSONSchema(matterDelegationsInputSchema, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = matterDelegationsInputSchema.safeParse(args ?? {});
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      const params = new URLSearchParams();
      if (parsed.data.matterId) params.set('matterId', parsed.data.matterId);
      if (parsed.data.status?.length) params.set('status', parsed.data.status.join(','));
      if (parsed.data.supervisorSessionId) {
        params.set('supervisorSessionId', parsed.data.supervisorSessionId);
      }
      if (parsed.data.childSessionId) params.set('childSessionId', parsed.data.childSessionId);
      if (parsed.data.onlyOpen) params.set('onlyOpen', '1');
      return ctx.request({
        method: 'GET',
        url: '/api/matters/delegations' + (params.size ? '?' + params : ''),
      });
    },
  },
  {
    name: 'matter_memory_upsert',
    title: '沉淀或更新事项共享记忆',
    description:
      '将已确认的项目目标、仓库规范、架构决策或阶段结论按 key 写入事项共享记忆，供同组及下级子事项会话按需继承读取。',
    access: 'read-write',
    exposure: 'eager',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: z.toJSONSchema(matterMemoryUpsertInputSchema, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = matterMemoryUpsertInputSchema.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      const { matterId, key, ...body } = parsed.data;
      return ctx.request({
        method: 'PUT',
        url: '/api/matters/' + encodeURIComponent(matterId) + '/memory/' + encodeURIComponent(key),
        payload: body,
      });
    },
  },
  {
    name: 'matter_memory_delete',
    title: '删除事项记忆条目',
    description: '删除事项中已过时的指定 key 共享记忆条目。',
    access: 'read-write',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: z.toJSONSchema(matterMemoryDeleteInputSchema, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = matterMemoryDeleteInputSchema.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      return ctx.request({
        method: 'DELETE',
        url:
          '/api/matters/' +
          encodeURIComponent(parsed.data.matterId) +
          '/memory/' +
          encodeURIComponent(parsed.data.key),
      });
    },
  },
];
