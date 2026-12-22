import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';

const templatesInputSchema = z.strictObject({});

export const matterTemplatesTool: PluginAgentToolDefinition = {
  name: 'matter_templates',
  title: '列出可用事项起手模板',
  description:
    '只读获取当前工作区生效的事项起手模板列表（含外部/组织扩展覆写），包含各模板 ID、适用受众、共享记忆骨架、默认策略与启动 Prompt。帮用户按场景一键建事项前先调用本工具，再把选中的 templateId 传给 matter_bootstrap。',
  access: 'read',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.toJSONSchema(templatesInputSchema, { target: 'draft-7', io: 'input' }),
  handler(args, ctx) {
    const parsed = templatesInputSchema.safeParse(args ?? {});
    if (!parsed.success) throw new PierError('invalid_request', 'Invalid tool arguments', 400);
    return ctx.request({ method: 'GET', url: '/api/matters/templates' });
  },
};
