import { PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import type { SyncPlan } from './model.ts';

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const syncTools: readonly PluginAgentToolDefinition[] = [
  {
    name: 'sync_status',
    title: 'Sync Status',
    description:
      '查看跨设备配置与记忆同步的只读摘要状态（Hub 角色、标准资产计数、在线设备状态、未解决冲突数与私有 Git 备份状态，不含任何密钥或本机覆盖配置）。',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    annotations: readOnlyAnnotations,
    async handler(_args, ctx) {
      return await ctx.request({ method: 'GET', url: '/api/sync/status' });
    },
  },
  {
    name: 'sync_plan_get',
    title: 'Get Sync Plan',
    description:
      '按计划 ID 查询只读脱敏后的同步 Dry-run 计划摘要与受影响目标文件路径（不暴露完整配置正文，不触发任何写入或回滚）。',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['planId'],
      properties: {
        planId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: '同步计划 ID。',
        },
      },
    },
    annotations: readOnlyAnnotations,
    async handler(args, ctx) {
      const planId = typeof args.planId === 'string' ? args.planId.trim() : '';
      if (!planId) {
        throw new PierError('invalid_request', 'planId 不能为空。', 400);
      }
      const res = (await ctx.request({
        method: 'GET',
        url: '/api/sync/plans/' + encodeURIComponent(planId),
      })) as { plan: SyncPlan };
      const plan = res.plan;
      return {
        plan: {
          id: plan.id,
          status: plan.status,
          createdAt: plan.createdAt,
          expiresAt: plan.expiresAt,
          ...(plan.appliedAt ? { appliedAt: plan.appliedAt } : {}),
          summary: plan.summary,
          devices: plan.devices,
          items: plan.items.map((item) => ({
            id: item.id,
            deviceId: item.deviceId,
            runtimeIds: item.runtimeIds,
            kind: item.kind,
            key: item.key,
            filePath: item.filePath,
            ...(item.effectiveFileNote ? { effectiveFileNote: item.effectiveFileNote } : {}),
            action: item.action,
            ...(item.reason ? { reason: item.reason } : {}),
            ...(item.conflictReason ? { conflictReason: item.conflictReason } : {}),
            ...(item.errorCode ? { errorCode: item.errorCode } : {}),
            ...(item.errorMessage ? { errorMessage: item.errorMessage } : {}),
            ...(item.baseRevision !== undefined ? { baseRevision: item.baseRevision } : {}),
            ...(item.hubRevision !== undefined ? { hubRevision: item.hubRevision } : {}),
          })),
        },
      };
    },
  },
];
