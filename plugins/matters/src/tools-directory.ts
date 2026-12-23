import { z } from 'zod';
import {
  PierError,
  disallowedToolNamePattern,
  disallowedToolsLimits,
  peerMessageReplyModes,
  peerSessionIdPattern,
} from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { directoryLimits } from './directory-model.ts';

const disallowedToolsSchema = z
  .array(z.string().regex(disallowedToolNamePattern).max(disallowedToolsLimits.maxLength))
  .max(disallowedToolsLimits.maxItems)
  .optional();

const listSchema = z.strictObject({
  q: z.string().max(256).optional().describe('可选关键词，按名称/模块/说明/负责人模糊检索。'),
  enabledOnly: z.boolean().optional().describe('设为 true 仅返回已启用的对外应答主控。'),
});

const registerSchema = z.strictObject({
  name: z.string().min(1).max(directoryLimits.nameChars).describe('对外应答主控短名称。'),
  module: z.string().min(1).max(directoryLimits.moduleChars).describe('负责模块或仓库短标签。'),
  sessionId: z
    .string()
    .regex(peerSessionIdPattern)
    .max(directoryLimits.sessionIdChars)
    .describe('目标会话 ID（支持本机或跨设备联邦会话 ID）。'),
  description: z
    .string()
    .max(directoryLimits.descriptionChars)
    .optional()
    .describe('对外能力与职责边界说明。'),
  matterId: z.string().min(1).max(directoryLimits.matterIdChars).optional(),
  ownerName: z.string().min(1).max(directoryLimits.ownerNameChars).optional(),
  enabled: z.boolean().optional(),
  maxRelayRounds: z
    .number()
    .int()
    .min(directoryLimits.minRelayRounds)
    .max(directoryLimits.maxRelayRounds)
    .optional()
    .describe('跨主控互回轮次上限（1..10，默认 3）。'),
  defaultDisallowedTools: disallowedToolsSchema.describe('可选默认禁用工具列表。'),
});

const callSchema = z.strictObject({
  directoryId: z.string().min(1).max(128).describe('对外主控名录条目 ID。'),
  text: z.string().min(1).max(directoryLimits.callTextChars).describe('发送给对外主控的消息。'),
  fromSessionId: z
    .string()
    .regex(peerSessionIdPattern)
    .max(directoryLimits.sessionIdChars)
    .optional()
    .describe('可选来源会话 ID（省略时自动从当前 MCP 会话上下文解析）。'),
  replyMode: z
    .enum(peerMessageReplyModes)
    .optional()
    .describe('回传模式：send-back / caller-waits / none。'),
  relayRound: z.number().int().min(1).max(100).optional().describe('互回轮次编号（默认 1）。'),
  requestId: z.uuid().optional().describe('可选幂等请求 UUID。'),
  disallowedTools: disallowedToolsSchema.describe('可选本次呼叫额外禁用的工具列表。'),
});

const callsSchema = z.strictObject({
  directoryId: z.string().min(1).max(128).optional().describe('可选按名录条目 ID 筛选。'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(directoryLimits.maxCallsLimit)
    .optional()
    .describe('返回条数上限（默认 50，最大 200）。'),
});

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const matterDirectoryTools: readonly PluginAgentToolDefinition[] = [
  {
    name: 'matter_directory_list',
    title: '检索对外应答主控名录',
    description: '按关键词或启用状态检索中心 Hub 登记的对外应答主控名录。',
    access: 'read',
    annotations: readOnlyAnnotations,
    inputSchema: z.toJSONSchema(listSchema, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = listSchema.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      const params = new URLSearchParams();
      if (parsed.data.q?.trim()) params.set('q', parsed.data.q.trim());
      if (parsed.data.enabledOnly) params.set('enabledOnly', 'true');
      return ctx.request({
        method: 'GET',
        url: '/api/plugins/matters/directory' + (params.size ? '?' + params : ''),
      });
    },
  },
  {
    name: 'matter_directory_register',
    title: '登记对外应答主控',
    description: '向中心 Hub 对外应答主控名录登记一条跨团队协作入口。',
    access: 'read-write',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: z.toJSONSchema(registerSchema, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = registerSchema.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      return ctx.request({
        method: 'POST',
        url: '/api/plugins/matters/directory',
        payload: parsed.data,
      });
    },
  },
  {
    name: 'matter_directory_call',
    title: '跨主控防环呼叫',
    description:
      '向对外应答主控名录中的条目发起带防环轮次校验、工具受限透传与审计记录的跨主控呼叫。',
    access: 'read-write',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: z.toJSONSchema(callSchema, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = callSchema.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      const { directoryId, ...payload } = parsed.data;
      return ctx.request({
        method: 'POST',
        url: '/api/plugins/matters/directory/' + encodeURIComponent(directoryId) + '/call',
        payload,
      });
    },
  },
  {
    name: 'matter_directory_calls',
    title: '查看跨主控呼叫审计日志',
    description: '查询最近的跨主控呼叫审计记录（含发送状态、防环拦截与截断摘要）。',
    access: 'read',
    annotations: readOnlyAnnotations,
    inputSchema: z.toJSONSchema(callsSchema, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = callsSchema.safeParse(args);
      if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      const params = new URLSearchParams();
      if (parsed.data.directoryId) params.set('directoryId', parsed.data.directoryId);
      if (parsed.data.limit !== undefined) params.set('limit', String(parsed.data.limit));
      return ctx.request({
        method: 'GET',
        url: '/api/plugins/matters/directory/calls' + (params.size ? '?' + params : ''),
      });
    },
  },
];
