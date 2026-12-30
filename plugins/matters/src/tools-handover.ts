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

const progressInput = z.strictObject({ matterId: z.string().min(1).max(128) });
export const distillInput = progressInput.extend({
  reviewId: z.uuid(),
  sources: z
    .array(
      z.strictObject({
        ref: z.string().regex(/^[0-9a-f]{16}$/),
        status: z.enum(['verified', 'pending']),
        summary: z.string().trim().min(1).max(4000),
      }),
    )
    .max(512),
});
export type DistillSubmission = z.infer<typeof distillInput>;

export const matterProgressTools: PluginAgentToolDefinition[] = [
  {
    name: 'matter_progress',
    title: '核对交接进度',
    access: 'read',
    description: '核对上次精馏以来发生变化的下级事项及待核实项，只读。',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: z.toJSONSchema(progressInput, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const { matterId } = progressInput.parse(args);
      return ctx.request({
        method: 'GET',
        url: `/api/matters/${encodeURIComponent(matterId)}/progress`,
      });
    },
  },
  {
    name: 'matter_distill_submit',
    title: '提交本次退休精馏核实结果',
    access: 'read-write',
    description:
      '仅在退休精馏期间，按核实清单原样引用 ref，提交各项进展或待核实原因。仅当前事项主控可提交。',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: z.toJSONSchema(distillInput, { target: 'draft-7', io: 'input' }),
    handler(args, ctx) {
      const payload = distillInput.parse(args);
      return ctx.request({
        method: 'POST',
        url: `/api/matters/${encodeURIComponent(payload.matterId)}/distill`,
        payload,
      });
    },
  },
];
