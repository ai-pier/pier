import type { InjectOptions } from 'fastify';
import { z } from 'zod';
import { trustDomains } from '@ai-pier/core';
import { agentIdPattern, providerIdPattern } from '@ai-pier/core/mcp-contracts';
import {
  routingBudgetSchema,
  routingEffortSchema,
  routingExplicitSchema,
  routingModelIdSchema,
  routingNeeds,
  routingOperations,
  routingPreferenceActions,
  routingRiskLevels,
  routingRoleSchema,
  routingScopeIdSchema,
  routingScopeSchema,
  routingTargetSchema,
} from '@ai-pier/core/routing';

export const routingAgentToolInputs = {
  route_recommend: z
    .strictObject({
      operation: z.enum(routingOperations).default('create'),
      role: routingRoleSchema.optional(),
      risk: z.enum(routingRiskLevels).optional(),
      needs: z.array(z.enum(routingNeeds)).max(4).optional(),
      budget: routingBudgetSchema.optional(),
      explicit: routingExplicitSchema.optional(),
      target: routingTargetSchema.optional(),
      scope: routingScopeSchema.optional(),
      scopeId: routingScopeIdSchema.optional(),
      allowedTrustDomains: z.array(z.enum(trustDomains)).max(trustDomains.length).optional(),
    })
    .refine((value) => value.operation === 'create' || Boolean(value.target?.sessionId), {
      message: 'operation "reply" or "fork" requires target.sessionId',
    }),
  route_preference_list: z.strictObject({
    scope: routingScopeSchema.optional(),
    scopeId: routingScopeIdSchema.optional(),
    action: z.enum(routingPreferenceActions).optional(),
    role: routingRoleSchema.optional(),
  }),
  route_preference_set: z.strictObject({
    id: z.string().min(1).max(128).optional(),
    scope: routingScopeSchema.optional(),
    scopeId: routingScopeIdSchema.optional(),
    action: z.enum(routingPreferenceActions),
    role: routingRoleSchema.optional(),
    agent: z.string().regex(agentIdPattern).optional(),
    provider: z.string().regex(providerIdPattern).optional(),
    model: routingModelIdSchema.optional(),
    effort: routingEffortSchema.optional(),
    note: z.string().max(280).optional(),
  }),
  route_preference_delete: z.strictObject({
    id: z.string().min(1).max(128),
  }),
  route_preference_reset: z.strictObject({
    scope: routingScopeSchema.optional(),
    scopeId: routingScopeIdSchema.optional(),
  }),
};

export const routingReadTools = ['route_recommend', 'route_preference_list'] as const;

export const routingAgentToolUnionMembers = [
  z.strictObject({
    tool: z.literal('route_recommend'),
    args: routingAgentToolInputs.route_recommend,
  }),
  z.strictObject({
    tool: z.literal('route_preference_list'),
    args: routingAgentToolInputs.route_preference_list,
  }),
  z.strictObject({
    tool: z.literal('route_preference_set'),
    args: routingAgentToolInputs.route_preference_set,
  }),
  z.strictObject({
    tool: z.literal('route_preference_delete'),
    args: routingAgentToolInputs.route_preference_delete,
  }),
  z.strictObject({
    tool: z.literal('route_preference_reset'),
    args: routingAgentToolInputs.route_preference_reset,
  }),
] as const;

export type RoutingToolCall =
  | { tool: 'route_recommend'; args: z.output<typeof routingAgentToolInputs.route_recommend> }
  | {
      tool: 'route_preference_list';
      args: z.output<typeof routingAgentToolInputs.route_preference_list>;
    }
  | {
      tool: 'route_preference_set';
      args: z.output<typeof routingAgentToolInputs.route_preference_set>;
    }
  | {
      tool: 'route_preference_delete';
      args: z.output<typeof routingAgentToolInputs.route_preference_delete>;
    }
  | {
      tool: 'route_preference_reset';
      args: z.output<typeof routingAgentToolInputs.route_preference_reset>;
    };

export function isRoutingToolCall(call: { tool: string }): call is RoutingToolCall {
  return (
    call.tool === 'route_recommend' ||
    call.tool === 'route_preference_list' ||
    call.tool === 'route_preference_set' ||
    call.tool === 'route_preference_delete' ||
    call.tool === 'route_preference_reset'
  );
}

export function buildRoutingToolRequest(call: RoutingToolCall): InjectOptions {
  switch (call.tool) {
    case 'route_recommend':
      return { method: 'POST', url: '/api/routing/recommend', payload: call.args };
    case 'route_preference_list': {
      const params = new URLSearchParams();
      if (call.args.scope) params.set('scope', call.args.scope);
      if (call.args.scopeId) params.set('scopeId', call.args.scopeId);
      if (call.args.action) params.set('action', call.args.action);
      if (call.args.role) params.set('role', call.args.role);
      return {
        method: 'GET',
        url: '/api/routing/preferences' + (params.size ? '?' + params : ''),
      };
    }
    case 'route_preference_set':
      return { method: 'POST', url: '/api/routing/preferences', payload: call.args };
    case 'route_preference_delete':
      return {
        method: 'DELETE',
        url: '/api/routing/preferences/' + encodeURIComponent(call.args.id),
      };
    case 'route_preference_reset':
      return { method: 'POST', url: '/api/routing/preferences/reset', payload: call.args };
  }
}

export interface RoutingMcpToolRegistrar {
  (
    name: string,
    config: {
      title: string;
      description: string;
      inputSchema: z.ZodType;
      annotations?: Record<string, unknown>;
    },
    handler: (args: Record<string, unknown>) => Promise<unknown>,
  ): void;
}

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export type RoutingAgentToolName =
  | 'route_recommend'
  | 'route_preference_list'
  | 'route_preference_set'
  | 'route_preference_delete'
  | 'route_preference_reset';

export function registerRoutingMcpTools(
  registerTool: RoutingMcpToolRegistrar,
  invoke: (fn: () => Promise<unknown>) => Promise<unknown>,
  callAgentTool: (tool: RoutingAgentToolName, args: Record<string, unknown>) => Promise<unknown>,
): void {
  registerTool(
    'route_recommend',
    {
      title: '只读模型与思考深度路由推荐',
      description:
        '根据授权实时目录、只读配额状态、版本化策略包与持久化偏好（本次明示 > 个人工作区 > 共享作用域 > 策略包 > 中立默认）返回紧凑的模型/档位推荐，不触发上游配额刷新。',
      inputSchema: routingAgentToolInputs.route_recommend,
      annotations: readOnly,
    },
    (args) => invoke(() => callAgentTool('route_recommend', args)),
  );
  registerTool(
    'route_preference_list',
    {
      title: '查看模型路由偏好规则',
      description: '列出个人当前工作区（默认）或指定共享作用域下的持久化模型路由偏好与禁用规则。',
      inputSchema: routingAgentToolInputs.route_preference_list,
      annotations: readOnly,
    },
    (args) => invoke(() => callAgentTool('route_preference_list', args)),
  );
  registerTool(
    'route_preference_set',
    {
      title: '设置模型路由偏好或禁用规则',
      description:
        '持久化保存一条版本化路由规则（forbid / require / prefer / capEffort）。未显式指定共享作用域时默认写入个人工作区（scope="workspace"），绝不污染共享记忆或仓库配置；仅当用户明确要求团队或分组共享时才传自定义 scope 与 scopeId。',
      inputSchema: routingAgentToolInputs.route_preference_set,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => invoke(() => callAgentTool('route_preference_set', args)),
  );
  registerTool(
    'route_preference_delete',
    {
      title: '撤销单条模型路由偏好规则',
      description: '按规则 ID 删除已保存的模型路由偏好或禁用规则。',
      inputSchema: routingAgentToolInputs.route_preference_delete,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => invoke(() => callAgentTool('route_preference_delete', args)),
  );
  registerTool(
    'route_preference_reset',
    {
      title: '重置作用域内的模型路由偏好',
      description: '清空个人当前工作区（默认）或指定共享作用域下的全部路由偏好规则并恢复默认。',
      inputSchema: routingAgentToolInputs.route_preference_reset,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => invoke(() => callAgentTool('route_preference_reset', args)),
  );
}
