import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import { parse, routeSchema } from './model.ts';
import type { PluginAgentToolContext, PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import {
  bootstrapSchema,
  createDelegationSchema,
  createMatterSchema,
  dispatchSchema,
  escalateSchema,
  idSchema,
  memoryKeySchema,
  memorySchema,
  noteSchema,
  reviewSchema,
} from './schemas.ts';

export const matterApi = '/api/matters-next';
const encode = encodeURIComponent;
type Request = Parameters<PluginAgentToolContext['request']>[0];

export function queryString(values: Record<string, string | boolean | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.size ? '?' + params : '';
}

function tool<Args extends object>(
  name: string,
  title: string,
  description: string,
  schema: z.ZodType<Args>,
  route: (args: Args) => Request,
  access: PluginAgentToolDefinition['access'] = 'read-write',
): PluginAgentToolDefinition {
  return {
    name,
    title,
    description,
    access,
    inputSchema: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }),
    annotations: { readOnlyHint: access === 'read' },
    handler(args, ctx) {
      const req = route(parse(schema, args));
      return ctx.request({ ...req, url: matterApi + req.url });
    },
  };
}

const memoryId = { matterId: idSchema, key: memoryKeySchema };
export const matterTools: PluginAgentToolDefinition[] = [
  tool(
    'matter_intake_candidates',
    '查看当前对话的归组候选',
    '仅自动归组对话可用。首次明确要动工时（无论首轮或调研后）先调用，查看归组粒度、当前 Git 仓库的 projectName/projectRoot，以及按目录匹配排序的活跃事项、主控目标和在办摘要。纯问答或调研请直接回答。',
    z.object({}).catchall(idSchema),
    (query) => ({ method: 'GET', url: '/intake/candidates' + queryString(query) }),
    'read',
  ),
  tool(
    'matter_route',
    '提交本对话的归组决定',
    '首次转入实干无歧义可直接落定：新建用 create_matter（project 粒度用项目/仓库名作 title、当前需求放 goal；requirement 粒度用需求名作 title），同项目新需求用 join_as_coordinator 填 matterId，已有需求后续工作用 delegate_to_coordinator 填 matterId、targetSupervisorId、goal，重复工作用 duplicate_in_progress 填 duplicateSessionId，独立推进用 standalone；多仓库或非 Git 父目录可用 projectPaths 绑定多个关联目录或先 suggest_only 确认。提交 suggest_only 或 duplicate_in_progress 后必须停手不改代码、不派子会话，等待用户点卡片（自动唤醒）或在对话答复后再次调用 matter_route 落定（create_matter/join_as_coordinator/delegate_to_coordinator/standalone）。身份由服务端提供。',
    z.object(routeSchema.shape).catchall(idSchema),
    (payload) => ({ method: 'POST', url: '/intake/route', payload }),
  ),
  tool(
    'matters_list',
    '列出事项',
    '按 parentId 筛选子事项，传 root 仅看顶层，省略列出全部活跃事项。',
    z.strictObject({ parentId: idSchema.optional(), includeArchived: z.boolean().optional() }),
    (query) => ({ method: 'GET', url: '/matters' + queryString(query) }),
    'read',
  ),
  tool(
    'matter_create',
    '创建事项',
    '创建根事项或在 parentId 下创建子事项。需要同步绑定或启动主控时用 matter_bootstrap。',
    createMatterSchema,
    (payload) => ({ method: 'POST', url: '/matters', payload }),
  ),
  tool(
    'matter_bootstrap',
    '创建事项并设置主控',
    '可用 initialMemory 写初始记忆。指定 coordinatorSessionId 绑定已有主控，或提供 prompt / launchCoordinator: true 与 cwd（可选 agent）启动新主控。',
    bootstrapSchema,
    (payload) => ({ method: 'POST', url: '/bootstrap', payload }),
  ),
  tool(
    'matter_context',
    '读取协作上下文',
    '用 matterId 或 sessionId 查询事项、继承记忆、花名册和托管进展。受限会话省略两者可查本人身份和所属事项。验收前核对最新 reviewRev。',
    z.strictObject({
      matterId: idSchema.optional(),
      sessionId: idSchema.optional(),
      query: z.string().max(512).optional(),
      onlyActive: z.boolean().optional(),
      includeDescendants: z.boolean().optional(),
    }),
    ({ matterId, sessionId, ...query }) => {
      if (!matterId && !sessionId) return { method: 'GET', url: '/context' + queryString(query) };
      if (matterId && sessionId)
        throw new PierError('invalid_request', '请指定 matterId 或 sessionId 中的一项。', 400);
      const path = matterId ? '/matters/' + encode(matterId) : '/sessions/' + encode(sessionId!);
      return { method: 'GET', url: path + '/context' + queryString(query) };
    },
    'read',
  ),
  tool(
    'matter_memory_upsert',
    '更新共享记忆',
    '按 key 记录已确认的目标、约束和决策，供本事项及下级会话按需读取。',
    memorySchema.extend(memoryId),
    ({ matterId, key, ...payload }) => ({
      method: 'PUT',
      url: '/matters/' + encode(matterId) + '/memory/' + encode(key),
      payload,
    }),
  ),
  tool(
    'matter_memory_delete',
    '删除共享记忆',
    '从指定事项删除一条已过时的记忆。',
    z.strictObject(memoryId),
    ({ matterId, key }) => ({
      method: 'DELETE',
      url: '/matters/' + encode(matterId) + '/memory/' + encode(key),
    }),
  ),
  tool(
    'matter_session_note',
    '更新会话索引',
    '核实进度后写回摘要、标签和工作状态。标记 done 或 archived 不会完成验收。',
    noteSchema.extend({ sessionId: idSchema }),
    ({ sessionId, ...payload }) => ({
      method: 'PATCH',
      url: '/sessions/' + encode(sessionId) + '/note',
      payload,
    }),
  ),
  tool(
    'matter_dispatch',
    '派发正式子会话',
    '主控为独立交付派发正式子会话并独立验收。用户已挂入的干活对话就是执行者，勿重复派发。work 默认自动隔离工作树；若当前在非 Git 父目录，派发改代码子会话时需显式指定具体子仓库 cwd，跨多个独立仓库的改动按仓库拆成多个子会话分别隔离。review 只读核查，plan 只读盲出方案，仅传原始诉求和代码基线。',
    z.strictObject({ ...dispatchSchema.shape, supervisorSessionId: idSchema.optional() }),
    (payload) => ({ method: 'POST', url: '/dispatch', payload }),
  ),
  tool(
    'matter_delegate',
    '托管已有会话或提交验收',
    '新建需 matterId、supervisorSessionId、childSessionId、goal。验收需 delegationId、reviewRev、decision、summary，callerSessionId 填主控本人。用户插话不接管，旧版本失效。accept 只留 suggestion，revise 需有效 blocking，服务端自动发返工清单。escalate 保留待决项。',
    z.strictObject({
      ...createDelegationSchema.partial().shape,
      ...reviewSchema.partial().shape,
      delegationId: idSchema.optional(),
    }),
    ({ delegationId, ...args }) =>
      delegationId
        ? {
            method: 'POST',
            url: '/delegations/' + encode(delegationId) + '/review',
            payload: parse(reviewSchema, args),
          }
        : { method: 'POST', url: '/delegations', payload: parse(createDelegationSchema, args) },
  ),
  tool(
    'matter_escalate',
    '上报卡点',
    '列明无法自行解决的原因和可选方案，交给用户处理。托管验收中的升级请用 matter_delegate 的 escalate 决定。',
    escalateSchema.extend({ delegationId: idSchema }),
    ({ delegationId, ...payload }) => ({
      method: 'POST',
      url: '/delegations/' + encode(delegationId) + '/escalate',
      payload,
    }),
  ),
];
