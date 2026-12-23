import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { matterMemoryKeyPattern } from './model.ts';
import { globalMemoryAudiences, globalMemoryLimits } from './global-memory-model.ts';

const listSchema = z.strictObject({
  audience: z
    .enum(globalMemoryAudiences)
    .optional()
    .describe('可选受众筛选：coordinators（仅所有主控）或 collaborators（全部协作会话）。'),
  includeDeleted: z.boolean().optional().describe('设为 true 同时返回已废止（墓碑）记录。'),
});

const getSchema = z.strictObject({
  key: z
    .string()
    .regex(matterMemoryKeyPattern)
    .describe('要读取的全局公共记忆主题键（小写字母/数字/._-）。'),
  includeDeleted: z.boolean().optional().describe('是否允许读取已废止的墓碑记录。'),
});

const upsertSchema = z.strictObject({
  key: z
    .string()
    .regex(matterMemoryKeyPattern)
    .describe('全局公共记忆主题键（如 mr-review-etiquette、release-freeze）。'),
  title: z.string().min(1).max(globalMemoryLimits.titleChars).describe('规则/记忆标题。'),
  summary: z
    .string()
    .max(globalMemoryLimits.summaryChars)
    .optional()
    .describe('可选 1–2 句精炼摘要（用于下一轮轻提示与索引展示；省略时自动提取首行）。'),
  content: z
    .string()
    .min(1)
    .max(globalMemoryLimits.contentChars)
    .describe('Markdown 完整规则/背景正文。'),
  audience: z
    .enum(globalMemoryAudiences)
    .optional()
    .describe('生效范围：coordinators（默认，仅所有主控）或 collaborators（所有协作会话）。'),
  updatedBy: z.string().max(globalMemoryLimits.updatedByChars).optional(),
  notifyRunning: z
    .boolean()
    .optional()
    .describe(
      '紧急规则开关：设为 true 时立即向当前正在运行中的匹配主控发一条轻提示（不唤醒空闲会话）。',
    ),
});

const deleteSchema = z.strictObject({
  key: z.string().regex(matterMemoryKeyPattern).describe('要废止/删除的全局公共记忆键。'),
  notifyRunning: z
    .boolean()
    .optional()
    .describe('设为 true 时立即向运行中的匹配主控发出废止轻提示（默认下一轮对话自动同步）。'),
});

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const matterGlobalMemoryTools: readonly PluginAgentToolDefinition[] = [
  {
    name: 'matter_global_memory_list',
    title: '查看全局公共记忆与同步状态',
    description:
      '读取工作区级全局公共记忆（跨所有事项生效的统一约定）以及各活跃主控的水位线同步状态。',
    access: 'read',
    annotations: readOnlyAnnotations,
    inputSchema: z.toJSONSchema(listSchema, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = listSchema.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      const params = new URLSearchParams();
      if (parsed.data.audience) params.set('audience', parsed.data.audience);
      if (parsed.data.includeDeleted) params.set('includeDeleted', '1');
      return ctx.request({
        method: 'GET',
        url: '/api/plugins/matters/global-memory' + (params.size ? '?' + params : ''),
      });
    },
  },
  {
    name: 'matter_global_memory_get',
    title: '读取单条全局公共记忆',
    description: '按主题键读取单条工作区级全局公共记忆完整正文与版本号。',
    access: 'read',
    annotations: readOnlyAnnotations,
    inputSchema: z.toJSONSchema(getSchema, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = getSchema.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      const qs = parsed.data.includeDeleted ? '?includeDeleted=1' : '';
      return ctx.request({
        method: 'GET',
        url: '/api/plugins/matters/global-memory/' + encodeURIComponent(parsed.data.key) + qs,
      });
    },
  },
  {
    name: 'matter_global_memory_upsert',
    title: '写入或更新全局公共记忆',
    description:
      '写入工作区级全局公共记忆并递增全局版本号；其他匹配主控会在下一轮对话自动无感收到增量轻提示，无需逐个群发。',
    access: 'read-write',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: z.toJSONSchema(upsertSchema, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = upsertSchema.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      const { key, ...payload } = parsed.data;
      return ctx.request({
        method: 'PUT',
        url: '/api/plugins/matters/global-memory/' + encodeURIComponent(key),
        payload,
      });
    },
  },
  {
    name: 'matter_global_memory_delete',
    title: '废止全局公共记忆',
    description:
      '软删除工作区级全局公共记忆并写入废止墓碑版本号，使其他主控在下一轮对话感知该约定已停止生效。',
    access: 'read-write',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: z.toJSONSchema(deleteSchema, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = deleteSchema.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      const qs = parsed.data.notifyRunning ? '?notifyRunning=1' : '';
      return ctx.request({
        method: 'DELETE',
        url: '/api/plugins/matters/global-memory/' + encodeURIComponent(parsed.data.key) + qs,
      });
    },
  },
];
