import { randomBytes } from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { z } from 'zod';
import {
  agentIdPattern,
  peerMessageReplyModes,
  peerSessionIdPattern,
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
import {
  buildRoutingToolRequest,
  isRoutingToolCall,
  routingAgentToolInputs,
  routingAgentToolUnionMembers,
  routingReadTools,
} from './routing/agent-tools.ts';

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

export const agentToolInputs = {
  workspace_devices: z.strictObject({ ifRevision: revision }),
  workspace_session_create: collaborativeCreationSchema.extend({
    deviceId: z.string().min(1).max(128),
    mentions: mentionsSchema,
    callerSessionId: z.string().min(1).max(200).optional(),
    supervisorSessionId: z.string().min(1).max(200).optional(),
    sourceSessionId: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('被 Fork 或跨 Runtime 接续的原会话 ID，用于通用血缘继承。'),
    lineageKind: z.enum(['fork', 'switch-runtime']).optional(),
    pluginData: z.record(z.string(), z.unknown()).optional(),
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
    fromSessionId: z
      .string()
      .regex(peerSessionIdPattern)
      .optional()
      .describe('发送方的完整工作区会话 ID。省略时使用已绑定的本机会话。'),
    replyMode: z
      .enum(peerMessageReplyModes)
      .optional()
      .describe(
        'caller-waits（有来源时默认）由发送方等待并读取；send-back 需提供来源，回传一次时用 none；none 单向通知，禁止自动回传。',
      ),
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
    agent: z
      .string()
      .regex(agentIdPattern)
      .optional()
      .describe('目标 Runtime/Agent ID；与源会话不同时按跨 Runtime 切换接续并继承血缘。'),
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
    setDefault: z
      .boolean()
      .optional()
      .describe(
        '可选：为 true 时同时将该通道设为对应 wireApi 协议的默认网关；为 false 时若该通道当前为默认则取消并恢复原生。',
      ),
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
  ...routingAgentToolInputs,
};

export const readTools = new Set([
  'workspace_devices',
  'sessions_find',
  'session_read',
  'session_wait',
  'providers_list',
  'provider_models',
  'session_shares_list',
  ...routingReadTools,
]);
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
  ...routingAgentToolUnionMembers,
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
        const { id, verify, setDefault, ...body } = call.args;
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
        const saved = await callInternal<Record<string, unknown>>({
          method: 'PUT',
          url: '/api/providers/' + encodeURIComponent(id),
          payload: body,
        });
        let provider = saved.data;
        let defaults: Record<string, string> | undefined;
        if (setDefault === true) {
          const updated = await callInternal<{ defaults: Record<string, string> }>({
            method: 'PUT',
            url: '/api/providers/defaults/' + encodeURIComponent(body.wireApi),
            payload: { providerId: id },
          });
          defaults = updated.data.defaults;
          provider = { ...provider, isDefault: true };
        } else if (setDefault === false && provider.isDefault === true) {
          const updated = await callInternal<{ defaults: Record<string, string> }>({
            method: 'PUT',
            url: '/api/providers/defaults/' + encodeURIComponent(body.wireApi),
            payload: { providerId: null },
          });
          defaults = updated.data.defaults;
          provider = { ...provider, isDefault: false };
        }
        return {
          provider,
          verified: verify,
          ...(defaults !== undefined && { defaults }),
        };
      }

      if (call.tool === 'providers_list') {
        const params = new URLSearchParams();
        if (call.args.agent) params.set('agent', call.args.agent);
        if (call.args.wireApi) params.set('wireApi', call.args.wireApi);
        const [listRes, defaultsRes] = await Promise.all([
          callInternal<unknown[]>({
            method: 'GET',
            url: '/api/providers' + (params.size ? '?' + params : ''),
          }),
          callInternal<{ defaults: Record<string, string> }>({
            method: 'GET',
            url: '/api/providers/defaults',
          }),
        ]);
        return { providers: listRes.data, defaults: defaultsRes.data.defaults };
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
      if (isRoutingToolCall(call)) {
        request = buildRoutingToolRequest(call);
      } else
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
            const { sessionId: id, ...payload } = call.args;
            request = {
              method: 'POST',
              url: '/api/sessions/' + encodeURIComponent(id) + '/messages',
              payload,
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
              agent: targetAgent,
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
                ...(targetAgent && { agent: targetAgent }),
              },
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
        }

      const res = await callInternal<object>(request, ifRevision);
      if (
        call.tool === 'session_read' ||
        call.tool === 'sessions_find' ||
        call.tool === 'workspace_devices'
      ) {
        const rev = /^(?:W\/)?"([a-f0-9]{64})"$/.exec(String(res.headers.etag))?.[1];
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
      if (call.tool === 'session_shares_list') {
        return { shares: res.data };
      }
      return res.data;
    } finally {
      prepared?.cleanup?.();
    }
  };
}
