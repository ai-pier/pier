import { randomBytes } from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { z } from 'zod';
import {
  agentIdPattern,
  delegationStatuses,
  matterContextModes,
  matterLimits,
  matterMemoryKeyPattern,
  matterSessionRoles,
  matterSessionWorkStates,
  pierMcpAccessModes,
  PierError,
  providerIdPattern,
  providerWireApis,
  sessionMentionLimits,
  sessionMentionModes,
  sessionWaitTargets,
  shareIdPattern,
  shareModes,
} from '@ai-pier/core';
import type { HubPrincipal } from './hub-policy.ts';
import { collaborationFilters, conversationLimits } from '@ai-pier/core/agent-view';
import { collaborativeCreationSchema } from './create-session.ts';
import { imagesSchema, settingsSchema } from './device-wire.ts';

const sessionId = z.string().min(1).max(200).describe('sessions_find 返回的完整会话 ID。');
const mentionSchema = z.strictObject({
  sessionId,
  title: z.string().max(sessionMentionLimits.titleChars).optional(),
  agent: z.string().regex(agentIdPattern).optional(),
  deviceName: z.string().max(128).optional(),
  cwd: z.string().max(1024).optional(),
  mode: z
    .enum(sessionMentionModes)
    .optional()
    .describe(
      'auto（默认：本机或已开协作纯引用，跨设备无协作自动附简洁摘要）/ reference / summary',
    ),
});
const mentionsSchema = z.array(mentionSchema).max(sessionMentionLimits.count).optional();
const requestId = z.uuid().describe('调用方生成的请求 ID，核对或再提交同一操作时沿用。');
const providerId = z
  .string()
  .regex(providerIdPattern)
  .describe('模型通道 ID（native 或网关 ID）。');
const publicHeaders = z.record(z.string().min(1).max(128), z.string().max(1024)).optional();
const revision = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .optional();

function generateSharePassword(length = 12) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = randomBytes(length);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

const matterContextSchema = z
  .strictObject({
    matterId: z.string().min(1).max(128).describe('目标事项分组 ID。'),
    role: z
      .enum(matterSessionRoles)
      .optional()
      .describe('角色：member（普通子会话）或 coordinator（主控会话）。'),
    contextMode: z
      .enum(matterContextModes)
      .optional()
      .describe('organize（仅归类，零注入）或 collaborate（开启事项协作上下文）。'),
    supervisorSessionId: z.string().min(1).max(200).optional().describe('可选上级主控会话 ID。'),
    goal: z.string().min(1).max(matterLimits.goalChars).optional().describe('委托子任务目标。'),
    acceptanceCriteria: z
      .string()
      .max(matterLimits.acceptanceChars)
      .optional()
      .describe('子任务验收标准。'),
    maxAutoRounds: z
      .number()
      .int()
      .min(0)
      .max(matterLimits.maxAutoRounds)
      .optional()
      .describe('自动推进打回上限（防死循环熔断）。'),
  })
  .optional();

export const agentToolInputs = {
  workspace_devices: z.strictObject({ ifRevision: revision }),
  workspace_session_create: collaborativeCreationSchema.extend({
    deviceId: z.string().min(1).max(128),
    mentions: mentionsSchema,
    matterContext: matterContextSchema,
  }),
  sessions_find: z.strictObject({
    query: z.string().max(512).default(''),
    agent: z.string().regex(agentIdPattern).optional(),
    deviceId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('workspace_devices 返回的完整设备 ID。'),
    collaboration: z.enum(collaborationFilters).optional().describe('按是否接入 Pier MCP 筛选。'),
    cursor: z
      .string()
      .max(512)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional()
      .describe('保持检索条件不变，传上一页返回的 nextCursor。'),
    ifRevision: revision,
    limit: z
      .number()
      .int()
      .min(1)
      .max(conversationLimits.maxMatches)
      .default(conversationLimits.defaultMatches),
  }),
  session_read: z.strictObject({
    sessionId,
    turns: z
      .number()
      .int()
      .min(1)
      .max(conversationLimits.maxTurns)
      .default(conversationLimits.defaultTurns),
    ifRevision: revision,
  }),
  session_wait: z.strictObject({
    sessionId,
    until: z
      .enum(sessionWaitTargets)
      .default('turn_end')
      .describe(
        '等待条件：turn_end（本轮结束或转入等待）、idle（会话空闲）、approval（出现待审批）、any_change（任意新事件）。',
      ),
    afterCursor: z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER)
      .optional()
      .describe(
        '可选起始事件游标；传入后先检查该游标之后是否已发生目标事件，避免发消息与等待之间的竞态。',
      ),
    timeoutSeconds: z
      .number()
      .int()
      .min(1)
      .max(300)
      .default(30)
      .describe('最长等待秒数（1 至 300，默认 30）。超时返回 timedOut: true 而非报错。'),
  }),
  session_send: z.strictObject({
    sessionId,
    text: z.string().max(64_000).default(''),
    images: imagesSchema,
    settings: settingsSchema.optional(),
    mentions: mentionsSchema,
    requestId,
  }),
  session_fork: z.strictObject({
    sessionId,
    requestId,
    text: z.string().max(64_000).optional(),
    images: imagesSchema,
    settings: settingsSchema.optional(),
    mentions: mentionsSchema,
    pierMcp: z.enum(pierMcpAccessModes).optional(),
  }),
  providers_list: z.strictObject({
    agent: z.string().regex(agentIdPattern).optional(),
    wireApi: z.enum(providerWireApis).optional(),
  }),
  provider_models: z.strictObject({
    providerId,
    refresh: z.boolean().optional(),
  }),
  provider_probe: z.strictObject({
    providerId: providerId.optional(),
    wireApi: z.enum(providerWireApis).optional(),
    baseUrl: z.string().min(1).max(2048).optional(),
    publicHeaders,
    apiKeyEnv: z.string().max(128).optional(),
    apiKey: z.string().max(4096).optional(),
    existingId: providerId.optional(),
  }),
  provider_upsert: z.strictObject({
    id: providerId,
    label: z.string().min(1).max(80),
    wireApi: z.enum(providerWireApis),
    baseUrl: z.string().min(1).max(2048),
    defaultModel: z.string().max(128).optional(),
    models: z.array(z.string().max(128)).max(100).optional(),
    publicHeaders,
    apiKeyEnv: z.string().max(128).optional(),
    apiKey: z.string().max(4096).optional(),
    agents: z.array(z.string().regex(agentIdPattern)).max(32).optional(),
    verify: z.boolean().default(true),
  }),
  provider_remove: z.strictObject({
    providerId,
  }),
  session_shares_list: z.strictObject({
    sessionId,
  }),
  session_share_create: z.strictObject({
    sessionId,
    password: z.string().min(6).max(1024).optional(),
    mode: z.enum(shareModes).default('read-only'),
    ttlHours: z.number().min(1).max(8760).nullable().optional(),
    origin: z.string().min(1).max(2048).optional(),
  }),
  session_share_revoke: z.strictObject({
    sessionId,
    shareId: z.string().regex(shareIdPattern),
  }),
  operation_get: z.strictObject({ requestId }),
  matters_list: z.strictObject({
    parentId: z
      .string()
      .max(128)
      .optional()
      .describe('可选父事项 ID；传 "root" 仅列出根级事项，省略列出全部活跃事项。'),
    includeArchived: z.boolean().default(false).describe('是否包含已归档事项。'),
  }),
  matter_create: z.strictObject({
    title: z.string().min(1).max(matterLimits.titleChars).describe('事项标题。'),
    parentId: z
      .string()
      .min(1)
      .max(128)
      .nullable()
      .optional()
      .describe('可选上级事项 ID（支持多级嵌套）；省略或 null 为根级事项。'),
    summary: z.string().max(matterLimits.summaryChars).optional().describe('事项背景与目标说明。'),
    policy: z
      .strictObject({
        defaultMaxAutoRounds: z.number().int().min(0).max(matterLimits.maxAutoRounds).optional(),
        autoWakeSupervisors: z.boolean().optional(),
      })
      .optional(),
  }),
  matter_session_note: z.strictObject({
    sessionId,
    summary: z.string().max(matterLimits.sessionSummaryChars).nullable().optional(),
    tags: z
      .array(z.string().min(1).max(matterLimits.sessionTagChars))
      .max(matterLimits.maxSessionTags)
      .optional(),
    workState: z.enum(matterSessionWorkStates).optional(),
    indexedSessionUpdatedAt: z.string().min(1).max(100).optional(),
    indexedBy: z.string().min(1).max(200).optional(),
  }),
  matter_context: z.strictObject({
    query: z.string().max(512).optional(),
    onlyActive: z.boolean().optional(),
    includeDescendants: z.boolean().optional(),
    matterId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('事项 ID（与 sessionId 二选一，优先用于直接查看某事项）。'),
    sessionId: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('会话 ID（自动解析该会话所属事项、继承记忆及上下级托管关系）。'),
  }),
  matter_memory_upsert: z.strictObject({
    matterId: z.string().min(1).max(128).describe('要写入记忆的事项 ID。'),
    key: z
      .string()
      .regex(matterMemoryKeyPattern)
      .describe('记忆主题键（小写字母/数字/._-，如 architecture、decisions、status）。'),
    title: z.string().min(1).max(matterLimits.memoryTitleChars).describe('记忆标题。'),
    content: z.string().min(1).max(matterLimits.memoryContentChars).describe('Markdown 记忆正文。'),
    updatedBy: z.string().max(200).optional().describe('更新者标识（如当前会话 ID）。'),
  }),
  matter_memory_delete: z.strictObject({
    matterId: z.string().min(1).max(128).describe('事项 ID。'),
    key: z.string().regex(matterMemoryKeyPattern).describe('要删除的记忆主题键。'),
  }),
  matter_dispatch: z.strictObject({
    matterId: z.string().min(1).max(128).describe('目标事项（或子事项）ID。'),
    supervisorSessionId: z
      .string()
      .min(1)
      .max(200)
      .describe('当前主控会话的完整 ID（完成后回调通知它）。'),
    agent: z.string().regex(agentIdPattern).optional().describe('默认继承主控运行时。'),
    cwd: z.string().min(1).max(4096).optional().describe('默认继承主控工作目录。'),
    text: z.string().min(1).max(64_000).describe('发给子会话的首条任务指令。'),
    goal: z.string().min(1).max(matterLimits.goalChars).describe('任务目标一句话摘要。'),
    acceptanceCriteria: z
      .string()
      .max(matterLimits.acceptanceChars)
      .optional()
      .describe('验收标准，供完成后核对。'),
    childRole: z
      .enum(matterSessionRoles)
      .default('member')
      .describe(
        '子会话角色：普通执行者用 member，下级分线主控用 coordinator（支持无限递归托管）。',
      ),
    deviceId: z.string().min(1).max(128).optional().describe('默认继承主控设备。'),
    settings: settingsSchema.optional(),
    pierMcp: z.enum(pierMcpAccessModes).default('read-write'),
    maxAutoRounds: z.number().int().min(0).max(matterLimits.maxAutoRounds).optional(),
    requestId: requestId.optional(),
  }),
  matter_delegate: z.strictObject({
    delegationId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('更新已有托管单时传入；新建托管关注已有会话时省略。'),
    matterId: z.string().min(1).max(128).optional().describe('新建托管单时必填：所属事项 ID。'),
    supervisorSessionId: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('主控会话 ID（新建必填，更新时传新值可转交负责人）。'),
    childSessionId: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('新建托管单时必填：被托管的子会话 ID。'),
    goal: z
      .string()
      .min(1)
      .max(matterLimits.goalChars)
      .optional()
      .describe('任务目标（新建必填）。'),
    acceptanceCriteria: z.string().max(matterLimits.acceptanceChars).optional(),
    status: z
      .enum(delegationStatuses)
      .optional()
      .describe('更新状态：验收通过传 completed，取消传 cancelled，恢复回调传 active。'),
    lastSummary: z.string().max(2000).optional().describe('更新结论或当前进展摘要。'),
    maxAutoRounds: z.number().int().min(0).max(matterLimits.maxAutoRounds).optional(),
    resetAutoRounds: z.boolean().optional().describe('重置自动打回计数。'),
  }),
  matter_escalate: z.strictObject({
    delegationId: z.string().min(1).max(128).describe('要升级的托管任务 ID。'),
    reason: z
      .string()
      .min(1)
      .max(matterLimits.escalationReasonChars)
      .describe('需要人工或上级处理的明确原因与卡点。'),
    options: z
      .array(z.string().min(1).max(matterLimits.escalationOptionChars))
      .max(matterLimits.maxEscalationOptions)
      .optional()
      .describe('可选建议方案列表，方便直接拍板。'),
    raisedBy: z.string().max(200).optional().describe('发起升级的会话 ID。'),
    toHuman: z
      .boolean()
      .default(true)
      .describe(
        'true（默认）直接升级到工作台「待介入」交给人处理；false 先尝试上报给直接上级主控会话。',
      ),
  }),
};

export const agentToolCall = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('workspace_devices'), args: agentToolInputs.workspace_devices }),
  z.strictObject({
    tool: z.literal('workspace_session_create'),
    args: agentToolInputs.workspace_session_create,
  }),
  z.strictObject({ tool: z.literal('sessions_find'), args: agentToolInputs.sessions_find }),
  z.strictObject({ tool: z.literal('session_read'), args: agentToolInputs.session_read }),
  z.strictObject({ tool: z.literal('session_wait'), args: agentToolInputs.session_wait }),
  z.strictObject({ tool: z.literal('session_send'), args: agentToolInputs.session_send }),
  z.strictObject({ tool: z.literal('session_fork'), args: agentToolInputs.session_fork }),
  z.strictObject({ tool: z.literal('providers_list'), args: agentToolInputs.providers_list }),
  z.strictObject({ tool: z.literal('provider_models'), args: agentToolInputs.provider_models }),
  z.strictObject({ tool: z.literal('provider_probe'), args: agentToolInputs.provider_probe }),
  z.strictObject({ tool: z.literal('provider_upsert'), args: agentToolInputs.provider_upsert }),
  z.strictObject({ tool: z.literal('provider_remove'), args: agentToolInputs.provider_remove }),
  z.strictObject({
    tool: z.literal('session_shares_list'),
    args: agentToolInputs.session_shares_list,
  }),
  z.strictObject({
    tool: z.literal('session_share_create'),
    args: agentToolInputs.session_share_create,
  }),
  z.strictObject({
    tool: z.literal('session_share_revoke'),
    args: agentToolInputs.session_share_revoke,
  }),
  z.strictObject({ tool: z.literal('operation_get'), args: agentToolInputs.operation_get }),
  z.strictObject({ tool: z.literal('matters_list'), args: agentToolInputs.matters_list }),
  z.strictObject({ tool: z.literal('matter_create'), args: agentToolInputs.matter_create }),
  z.strictObject({
    tool: z.literal('matter_session_note'),
    args: agentToolInputs.matter_session_note,
  }),
  z.strictObject({ tool: z.literal('matter_context'), args: agentToolInputs.matter_context }),
  z.strictObject({
    tool: z.literal('matter_memory_upsert'),
    args: agentToolInputs.matter_memory_upsert,
  }),
  z.strictObject({
    tool: z.literal('matter_memory_delete'),
    args: agentToolInputs.matter_memory_delete,
  }),
  z.strictObject({ tool: z.literal('matter_dispatch'), args: agentToolInputs.matter_dispatch }),
  z.strictObject({ tool: z.literal('matter_delegate'), args: agentToolInputs.matter_delegate }),
  z.strictObject({ tool: z.literal('matter_escalate'), args: agentToolInputs.matter_escalate }),
]);
export type AgentToolCall = z.output<typeof agentToolCall>;

export function parseAgentToolCall(input: unknown) {
  const parsed = agentToolCall.safeParse(input);
  if (!parsed.success) throw new PierError('invalid_request', '会话工具请求无效。', 400);
  if (
    parsed.data.tool === 'session_send' &&
    !parsed.data.args.text.trim() &&
    !parsed.data.args.images?.length
  ) {
    throw new PierError('invalid_request', '请填写消息或添加图片。', 400);
  }
  if (
    parsed.data.tool === 'provider_probe' &&
    !parsed.data.args.providerId &&
    (!parsed.data.args.wireApi || !parsed.data.args.baseUrl)
  ) {
    throw new PierError(
      'invalid_request',
      '请提供已保存的 providerId，或同时提供 wireApi 和 baseUrl 以验证草稿网关。',
      400,
    );
  }
  if (
    parsed.data.tool === 'matter_context' &&
    !parsed.data.args.matterId &&
    !parsed.data.args.sessionId
  ) {
    throw new PierError('invalid_request', '请提供 matterId 或 sessionId 以读取事项上下文。', 400);
  }
  if (
    parsed.data.tool === 'matter_delegate' &&
    !parsed.data.args.delegationId &&
    (!parsed.data.args.matterId ||
      !parsed.data.args.supervisorSessionId ||
      !parsed.data.args.childSessionId ||
      !parsed.data.args.goal)
  ) {
    throw new PierError(
      'invalid_request',
      '新建托管单时必须提供 matterId、supervisorSessionId、childSessionId 和 goal；更新请传 delegationId。',
      400,
    );
  }
  return parsed.data;
}

export interface AgentToolExecutionContext {
  ownerId?: string;
  principal?: HubPrincipal;
}

/** Dispatch only the fixed tool operations through their normal authenticated handlers. */
export function createAgentToolExecutor(
  app: FastifyInstance,
  token: string,
  prepareContext?: (context?: AgentToolExecutionContext) => {
    headers?: Record<string, string>;
    cleanup?: () => void;
  },
) {
  return async (call: AgentToolCall, context?: AgentToolExecutionContext): Promise<object> => {
    const prepared = prepareContext?.(context);
    const contextHeaders = prepared?.headers;
    async function callInternal<T>(
      request: InjectOptions,
      ifRevision?: string,
    ): Promise<{
      data: T;
      statusCode: number;
      headers: Record<string, unknown>;
    }> {
      const response = await app.inject({
        ...request,
        headers: {
          ...request.headers,
          ...contextHeaders,
          authorization: 'Bearer ' + token,
          ...(ifRevision && { 'if-none-match': '"' + ifRevision + '"' }),
        },
      });
      if (response.statusCode >= 400) {
        const { error } = response.json<{ error: { code: string; message: string } }>();
        throw new PierError(error.code, error.message, response.statusCode);
      }
      return {
        data: response.statusCode === 304 ? (undefined as T) : response.json<T>(),
        statusCode: response.statusCode,
        headers: response.headers as Record<string, unknown>,
      };
    }

    try {
      const ifRevision = 'ifRevision' in call.args ? call.args.ifRevision : undefined;

      if (call.tool === 'provider_upsert') {
        const { id, verify, ...body } = call.args;
        if (verify) {
          const probeRes = await callInternal<{ ok: boolean; error?: string }>({
            method: 'POST',
            url: '/api/providers/probe',
            payload: {
              wireApi: body.wireApi,
              baseUrl: body.baseUrl,
              ...(body.publicHeaders && { publicHeaders: body.publicHeaders }),
              ...(body.apiKeyEnv && { apiKeyEnv: body.apiKeyEnv }),
              ...(body.apiKey !== undefined && { apiKey: body.apiKey }),
              existingId: id,
            },
          });
          if (!probeRes.data.ok) {
            throw new PierError(
              'provider_verification_failed',
              `网关验证未通过：${probeRes.data.error ?? '无法连接上游网关'}`,
              422,
            );
          }
        }
        const saved = await callInternal<object>({
          method: 'PUT',
          url: '/api/providers/' + encodeURIComponent(id),
          payload: body,
        });
        return { provider: saved.data, verified: verify };
      }

      if (call.tool === 'session_share_create') {
        const { sessionId: id, password: given, mode, ttlHours, origin } = call.args;
        const generated = !given;
        const password = given ?? generateSharePassword();
        const created = await callInternal<{ id: string } & Record<string, unknown>>({
          method: 'POST',
          url: '/api/sessions/' + encodeURIComponent(id) + '/shares',
          payload: {
            password,
            mode,
            ...(ttlHours !== undefined && { ttlHours }),
          },
        });
        const url = origin ? origin.replace(/\/+$/, '') + '/#share=' + created.data.id : undefined;
        return {
          share: created.data,
          ...(generated && { password }),
          ...(url && { url }),
        };
      }

      let request: InjectOptions;
      switch (call.tool) {
        case 'workspace_devices':
          request = { method: 'GET', url: '/api/workspace/devices' };
          break;
        case 'workspace_session_create':
          request = { method: 'POST', url: '/api/workspace/sessions', payload: call.args };
          break;
        case 'sessions_find': {
          const { query, agent, limit, deviceId, collaboration, cursor } = call.args;
          const params = new URLSearchParams({ query, limit: String(limit) });
          if (agent) params.set('agent', agent);
          if (deviceId) params.set('deviceId', deviceId);
          if (collaboration) params.set('collaboration', collaboration);
          if (cursor) params.set('cursor', cursor);
          request = { method: 'GET', url: '/api/sessions/search?' + params };
          break;
        }
        case 'session_read': {
          const { sessionId: id, turns } = call.args;
          request = {
            method: 'GET',
            url: '/api/sessions/' + encodeURIComponent(id) + '/conversation?turns=' + turns,
          };
          break;
        }
        case 'session_wait': {
          const { sessionId: id, until, afterCursor, timeoutSeconds } = call.args;
          request = {
            method: 'POST',
            url: '/api/sessions/' + encodeURIComponent(id) + '/wait',
            payload: {
              until,
              timeoutSeconds,
              ...(afterCursor !== undefined && { afterCursor }),
            },
          };
          break;
        }
        case 'session_send': {
          const { sessionId: id, text, images, settings, mentions, requestId: reqId } = call.args;
          request = {
            method: 'POST',
            url: '/api/sessions/' + encodeURIComponent(id) + '/messages',
            payload: {
              text,
              requestId: reqId,
              ...(images?.length && { images }),
              ...(settings && { settings }),
              ...(mentions?.length && { mentions }),
            },
          };
          break;
        }
        case 'session_fork': {
          const {
            sessionId: id,
            text,
            images,
            settings,
            mentions,
            pierMcp,
            requestId: reqId,
          } = call.args;
          request = {
            method: 'POST',
            url: '/api/sessions/' + encodeURIComponent(id) + '/fork',
            payload: {
              requestId: reqId,
              ...(text !== undefined && { text }),
              ...(images?.length && { images }),
              ...(settings && { settings }),
              ...(mentions?.length && { mentions }),
              ...(pierMcp && { pierMcp }),
            },
          };
          break;
        }
        case 'providers_list': {
          const params = new URLSearchParams();
          if (call.args.agent) params.set('agent', call.args.agent);
          if (call.args.wireApi) params.set('wireApi', call.args.wireApi);
          request = {
            method: 'GET',
            url: '/api/providers' + (params.size ? '?' + params : ''),
          };
          break;
        }
        case 'provider_models': {
          const query = call.args.refresh ? '?refresh=1' : '';
          request = {
            method: 'GET',
            url: '/api/providers/' + encodeURIComponent(call.args.providerId) + '/models' + query,
          };
          break;
        }
        case 'provider_probe': {
          if (call.args.providerId) {
            request = {
              method: 'POST',
              url: '/api/providers/' + encodeURIComponent(call.args.providerId) + '/probe',
            };
          } else {
            const { providerId: _omit, ...draft } = call.args;
            request = {
              method: 'POST',
              url: '/api/providers/probe',
              payload: draft,
            };
          }
          break;
        }
        case 'provider_remove':
          request = {
            method: 'DELETE',
            url: '/api/providers/' + encodeURIComponent(call.args.providerId),
          };
          break;
        case 'session_shares_list':
          request = {
            method: 'GET',
            url: '/api/sessions/' + encodeURIComponent(call.args.sessionId) + '/shares',
          };
          break;
        case 'session_share_revoke':
          request = {
            method: 'DELETE',
            url:
              '/api/sessions/' +
              encodeURIComponent(call.args.sessionId) +
              '/shares/' +
              encodeURIComponent(call.args.shareId),
          };
          break;
        case 'operation_get':
          request = { method: 'GET', url: '/api/operations/' + call.args.requestId };
          break;
        case 'matters_list': {
          const params = new URLSearchParams();
          if (call.args.parentId !== undefined) params.set('parentId', call.args.parentId);
          if (call.args.includeArchived) params.set('includeArchived', '1');
          request = {
            method: 'GET',
            url: '/api/matters' + (params.size ? '?' + params : ''),
          };
          break;
        }
        case 'matter_create':
          request = { method: 'POST', url: '/api/matters', payload: call.args };
          break;
        case 'matter_context': {
          const { matterId, sessionId, query, onlyActive, includeDescendants } = call.args;
          const params = new URLSearchParams();
          if (matterId && sessionId) params.set('sessionId', sessionId);
          if (query) params.set('query', query);
          if (onlyActive) params.set('onlyActive', '1');
          if (includeDescendants) params.set('includeDescendants', '1');
          const path = matterId
            ? encodeURIComponent(matterId)
            : 'sessions/' + encodeURIComponent(sessionId!) + '/context';
          request = {
            method: 'GET',
            url: '/api/matters/' + path + (params.size ? '?' + params : ''),
          };
          break;
        }
        case 'matter_session_note': {
          const { sessionId, ...payload } = call.args;
          request = {
            method: 'PATCH',
            url: '/api/matters/sessions/' + encodeURIComponent(sessionId) + '/index',
            payload,
          };
          break;
        }
        case 'matter_memory_upsert': {
          const { matterId, key, ...body } = call.args;
          request = {
            method: 'PUT',
            url:
              '/api/matters/' + encodeURIComponent(matterId) + '/memory/' + encodeURIComponent(key),
            payload: body,
          };
          break;
        }
        case 'matter_memory_delete':
          request = {
            method: 'DELETE',
            url:
              '/api/matters/' +
              encodeURIComponent(call.args.matterId) +
              '/memory/' +
              encodeURIComponent(call.args.key),
          };
          break;
        case 'matter_dispatch':
          request = { method: 'POST', url: '/api/matters/dispatch', payload: call.args };
          break;
        case 'matter_delegate':
          if (call.args.delegationId) {
            const {
              delegationId,
              matterId: _omitMatter,
              childSessionId: _omitChild,
              ...patch
            } = call.args;
            request = {
              method: 'PATCH',
              url: '/api/matters/delegations/' + encodeURIComponent(delegationId),
              payload: patch,
            };
          } else {
            const {
              delegationId: _omitId,
              status: _omitStatus,
              lastSummary: _omitSummary,
              resetAutoRounds: _omitReset,
              ...createBody
            } = call.args;
            request = {
              method: 'POST',
              url: '/api/matters/delegations',
              payload: createBody,
            };
          }
          break;
        case 'matter_escalate': {
          const { delegationId, ...body } = call.args;
          request = {
            method: 'POST',
            url: '/api/matters/delegations/' + encodeURIComponent(delegationId) + '/escalate',
            payload: body,
          };
          break;
        }
      }

      const res = await callInternal<object>(request, ifRevision);
      if (
        call.tool === 'session_read' ||
        call.tool === 'sessions_find' ||
        call.tool === 'workspace_devices'
      ) {
        const rev = /^"([a-f0-9]{64})"$/.exec(String(res.headers.etag))?.[1];
        if (!rev) throw new PierError('invalid_revision', '读取回执缺少版本标识。', 502);
        if (res.statusCode === 304) return { changed: false, revision: rev };
        return {
          ...(call.tool === 'session_read' ? { conversation: res.data } : res.data),
          changed: true,
          revision: rev,
        };
      }
      if (call.tool === 'session_send') {
        return {
          sessionId: call.args.sessionId,
          requestId: call.args.requestId,
          receipt: res.data,
        };
      }
      if (call.tool === 'session_fork') {
        return {
          sourceSessionId: call.args.sessionId,
          requestId: call.args.requestId,
          receipt: res.data,
        };
      }
      if (call.tool === 'providers_list') {
        return { providers: res.data };
      }
      if (call.tool === 'session_shares_list') {
        return { shares: res.data };
      }
      return res.data;
    } finally {
      prepared?.cleanup?.();
    }
  };
}
