import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { handoverCoordinatorRequestSchema } from './handover-types.ts';

const matterHandoverInput = handoverCoordinatorRequestSchema.extend({
  matterId: z.string().min(1).max(128).describe('要执行主控交接的事项 ID。'),
});

export const matterHandoverTool: PluginAgentToolDefinition = {
  name: 'matter_handover',
  title: '一键原子交接事项主控并移交在途托管单',
  description:
    '单事务原子将事项主控权交接给目标会话：降级原主控（或未传 fromSessionId 时的全部其他主控）为 member/done、升格目标会话为活跃 coordinator、批量改绑非终态托管单与回调队列，并容错发送停手通知与结构化交接卡。重复提交同一 toSessionId 天然幂等。',
  access: 'read-write',
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  inputSchema: z.toJSONSchema(matterHandoverInput, { target: 'draft-7', io: 'input' }),
  handler(args, ctx) {
    const parsed = matterHandoverInput.safeParse(args);
    if (!parsed.success) {
      throw new PierError('invalid_request', 'Invalid tool arguments', 400);
    }
    const { matterId, ...payload } = parsed.data;
    return ctx.request({
      method: 'POST',
      url: '/api/matters/' + encodeURIComponent(matterId) + '/handover',
      payload,
    });
  },
};
