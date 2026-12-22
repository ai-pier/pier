import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { contextPackLimits, contextPackRoleSchema } from './context-pack.ts';

const getInput = z.strictObject({
  matterId: z.string().min(1).max(128).describe('要查看派发约束包的事项 ID。'),
});

const setInput = z.strictObject({
  matterId: z.string().min(1).max(128).describe('要更新派发约束包的事项 ID。'),
  role: contextPackRoleSchema.describe(
    '目标路由角色键（如 default / work / review / debug / research / architecture / plan / triage / fast / visual）。',
  ),
  content: z
    .string()
    .trim()
    .min(1)
    .max(contextPackLimits.maxPackChars)
    .nullable()
    .describe('紧凑公共约束文本（<= 2000 字符）；传 null 删除该角色约束包。'),
});

export const matterContextPackTools: PluginAgentToolDefinition[] = [
  {
    name: 'matter_context_pack_get',
    title: '查看事项派发约束包',
    description:
      '只读查看事项自身及可见祖先配置的派发约束包（按 role 或 default 索引）。派发子会话时会自动按 role -> default 匹配并注入紧凑头部。',
    access: 'read',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: z.toJSONSchema(getInput, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = getInput.safeParse(args);
      if (!parsed.success) {
        throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      }
      return ctx.request({
        method: 'GET',
        url: '/api/matters/' + encodeURIComponent(parsed.data.matterId) + '/context-packs',
      });
    },
  },
  {
    name: 'matter_context_pack_set',
    title: '设置或删除事项派发约束包',
    description:
      '为指定事项的某路由角色（或 default）写入紧凑公共派发约束文本（单包 <= 2000 字符），避免每次派发重复粘贴公共规范；传 content=null 可删除。',
    access: 'read-write',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: z.toJSONSchema(setInput, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const parsed = setInput.safeParse(args);
      if (!parsed.success) {
        throw new PierError('invalid_request', 'Invalid tool arguments', 400);
      }
      const { matterId, role, content } = parsed.data;
      const url =
        '/api/matters/' +
        encodeURIComponent(matterId) +
        '/context-packs/' +
        encodeURIComponent(role);
      if (content === null) {
        return ctx.request({ method: 'DELETE', url });
      }
      return ctx.request({ method: 'PUT', url, payload: { content } });
    },
  },
];
