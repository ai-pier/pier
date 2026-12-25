import { setTimeout as delay } from 'node:timers/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { PierError, replyImageLimits, type PierMcpAccess } from '@ai-pier/core';
import { PierClientError, PierClient } from '@ai-pier/sdk';
import { loadSessionSendImages } from './agent-mcp-images.ts';
import { agentToolInputs, readTools } from './agent-tools.ts';
import { registerRoutingMcpTools } from './routing/agent-tools.ts';
import { imagesSchema } from './reply-schemas.ts';

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const mcpSendInput = agentToolInputs.session_send.extend({
  text: z.string().max(64_000).default('').describe('发送给目标会话的文本消息；附带图片时可省略。'),
  imagePaths: z
    .array(z.string().min(1).max(4096))
    .max(replyImageLimits.count)
    .optional()
    .describe(
      `本机图片的绝对路径列表（支持 PNG/JPEG/WebP/GIF，最多 ${replyImageLimits.count} 张），由本地 MCP 进程读取并随消息转发到目标会话（支持跨设备）。`,
    ),
  images: imagesSchema.describe('可选的内联 base64 图片数组，通常优先使用 imagePaths。'),
  settings: agentToolInputs.session_send.shape.settings.describe(
    '可选下一轮模型、思考深度或权限模式设置（切换 provider 请改用 session_fork）。',
  ),
});

const mcpForkInput = z.strictObject({
  sessionId: agentToolInputs.session_fork.shape.sessionId,
  requestId: agentToolInputs.session_fork.shape.requestId,
  text: z
    .string()
    .max(64_000)
    .optional()
    .describe('可选首条消息（Codex 可省略实现零消息即时 Fork；Claude Code 需提供首条消息）。'),
  imagePaths: z
    .array(z.string().min(1).max(4096))
    .max(replyImageLimits.count)
    .optional()
    .describe('可选随首条消息附带的本机图片绝对路径列表。'),
  images: imagesSchema,
  settings: agentToolInputs.session_fork.shape.settings.describe(
    '目标模型通道（provider）与可选模型（model）、思考深度（effort）、权限模式（permissionMode）。',
  ),
  pierMcp: agentToolInputs.session_fork.shape.pierMcp,
});

function result(data: object, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: { ...data },
    ...(isError && { isError: true }),
  };
}
const MCP_CONNECT_RETRY_DELAYS_MS = [150, 300, 500, 800, 1000] as const;

/** True only when the local TCP connect was refused before any HTTP bytes could reach pier serve. */
export function isLocalConnectionRefused(error: unknown, depth = 0): boolean {
  if (
    depth > 4 ||
    !error ||
    typeof error !== 'object' ||
    error instanceof PierClientError ||
    error instanceof PierError
  ) {
    return false;
  }
  const record = error as { code?: unknown; cause?: unknown; errors?: unknown };
  if (record.code === 'ECONNREFUSED') return true;
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    return record.errors.every((item) => isLocalConnectionRefused(item, depth + 1));
  }
  return record.cause !== undefined && isLocalConnectionRefused(record.cause, depth + 1);
}

export async function callWithRestartBackoff<T>(
  call: () => Promise<T>,
  delaysMs: readonly number[] = MCP_CONNECT_RETRY_DELAYS_MS,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (cause) {
      if (signal?.aborted || attempt >= delaysMs.length || !isLocalConnectionRefused(cause)) {
        throw cause;
      }
      await delay(delaysMs[attempt], undefined, { signal });
    }
  }
}

async function invoke(
  call: () => Promise<object>,
  operationId?: string,
  signal?: AbortSignal,
): Promise<CallToolResult> {
  try {
    return result(await callWithRestartBackoff(call, MCP_CONNECT_RETRY_DELAYS_MS, signal));
  } catch (cause) {
    const error =
      cause instanceof PierClientError
        ? {
            code: cause.code,
            message: cause.message,
            httpStatus: cause.status,
            httpRequestId: cause.requestId,
          }
        : cause instanceof PierError
          ? {
              code: cause.code,
              message: cause.message,
              httpStatus: cause.status,
            }
          : { code: 'transport_error', message: '本机会话服务未返回有效响应。' };
    return result({ error, ...(operationId && { requestId: operationId }) }, true);
  }
}

/** Hosts and authentication live in the same PierClient used by the CLI and Web. stdout belongs to MCP. */
export async function serveAgentMcp(
  baseUrl: string,
  openLocalClient: () => PierClient,
  access: PierMcpAccess,
): Promise<void> {
  const credential = process.env.PIER_MCP_SESSION_CREDENTIAL;
  const caller =
    credential === undefined
      ? {
          sessionId: process.env.PIER_SESSION_ID,
          requestId: process.env.PIER_REQUEST_ID,
        }
      : undefined;
  const client =
    credential === undefined
      ? openLocalClient()
      : new PierClient({
          baseUrl,
          fetch(input, init) {
            const headers = new Headers(init?.headers);
            headers.set('x-pier-mcp-session-credential', credential);
            return fetch(input, { ...init, headers });
          },
        });
  const server = new Server({ name: 'ai-pier', version: '0.1.0' }, { capabilities: { tools: {} } });
  const transport = new StdioServerTransport();
  const shutdownController = new AbortController();
  const { signal } = shutdownController;
  const invokeTool = (call: () => Promise<object>, operationId?: string) =>
    invoke(call, operationId, signal);
  const inFlightRequestIds = new Set<string>();
  let stdinEnded = false;
  let drainCheckScheduled = false;
  let closing = false;
  let startupError: unknown;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const shutdown = async () => {
    if (closing) return;
    closing = true;
    shutdownController.abort();
    process.stdin.off('end', onStdinEnd);
    process.stdin.off('close', onStdinClose);
    try {
      await server.close();
    } catch {
      /* transport already closed */
    }
    resolveDone();
  };

  const scheduleDrainCheck = () => {
    if (closing || !stdinEnded || drainCheckScheduled) return;
    drainCheckScheduled = true;
    setImmediate(() => {
      drainCheckScheduled = false;
      if (!closing && stdinEnded && inFlightRequestIds.size === 0) {
        void shutdown();
      }
    });
  };

  const onStdinEnd = () => {
    stdinEnded = true;
    scheduleDrainCheck();
  };
  const onStdinClose = () => {
    stdinEnded = true;
    scheduleDrainCheck();
  };
  const onStdoutError = (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') {
      // Keep this handler attached through shutdown so concurrent trailing writes
      // cannot surface a second EPIPE as an uncaughtException.
      void shutdown();
      return;
    }
    throw error;
  };
  process.stdin.once('end', onStdinEnd);
  process.stdin.once('close', onStdinClose);
  process.stdout.on('error', onStdoutError);
  const tools: Tool[] = [];
  const calls = new Map<string, (input: Record<string, unknown>) => Promise<CallToolResult>>();
  function registerTool<S extends z.ZodObject>(
    name: string,
    config: {
      inputSchema: S;
      title: string;
      description: string;
      annotations: Tool['annotations'];
    },
    run: (args: z.output<S>) => Promise<CallToolResult>,
  ) {
    if (credential !== undefined || (access === 'read' && !readTools.has(name))) return;
    tools.push({
      ...config,
      name,
      inputSchema: z.toJSONSchema(config.inputSchema, {
        target: 'draft-7',
        io: 'input',
      }) as Tool['inputSchema'],
    });
    calls.set(name, async (input) => {
      const parsed = await config.inputSchema.safeParseAsync(input);
      if (!parsed.success)
        return result(
          { error: { code: 'invalid_request', message: 'Invalid tool arguments' } },
          true,
        );
      return run(parsed.data);
    });
  }
  registerTool(
    'workspace_devices',
    {
      title: '查看工作区设备',
      description:
        '列出同一配对工作区的中心和采集设备，包括设备 ID、名称、在线状态与已发布会话数。按设备查看会话时，把该 ID 传给 sessions_find。重复查询可传 ifRevision。',
      inputSchema: agentToolInputs.workspace_devices,
      annotations: readOnly,
    },
    (args) => invokeTool(() => client.callAgentTool('workspace_devices', args)),
  );
  registerTool(
    'sessions_find',
    {
      title: '查找会话',
      description:
        '检索工作区各设备已发布的原生会话目录。deviceId 取自 workspace_devices。支持按 Agent、标题、项目路径和会话 ID 检索，空查询列出最近的会话。继续分页沿用原条件和 nextCursor。缓存了同一页结果时可传 ifRevision。用 sessions[].id 读取或续聊，条目未带 device 时来源为汇总中心。',
      inputSchema: agentToolInputs.sessions_find,
      annotations: readOnly,
    },
    (args) => invokeTool(() => client.callAgentTool('sessions_find', args)),
  );

  registerTool(
    'session_read',
    {
      title: '读取原会话',
      description:
        '读取原会话最近的对话轮次和执行状态；传上次相同窗口的 revision 可确认内容是否变化。',
      inputSchema: agentToolInputs.session_read,
      annotations: readOnly,
    },
    (args) => invokeTool(() => client.callAgentTool('session_read', args)),
  );

  registerTool(
    'session_wait',
    {
      title: '等待会话到达目标状态',
      description:
        '基于服务端原生事件流等待指定会话到达目标状态（turn_end、idle、approval、any_change），无需轮询 session_read。超时返回 timedOut: true 及最新 cursor，可用于下一轮续等。',
      inputSchema: agentToolInputs.session_wait,
      annotations: readOnly,
    },
    (args) => invokeTool(() => client.callAgentTool('session_wait', args)),
  );

  registerTool(
    'providers_list',
    {
      title: '列出可用模型通道与代理网关',
      description:
        '列出内置原生通道、已安装插件扩展通道及本机自定义代理 API 网关（含每项的 isDefault 标记及各协议 defaults 默认映射，绝不返回明文 API Key）。可按 agent 或 wireApi 过滤。',
      inputSchema: agentToolInputs.providers_list,
      annotations: readOnly,
    },
    (args) => invokeTool(() => client.callAgentTool('providers_list', args)),
  );

  registerTool(
    'provider_models',
    {
      title: '拉取通道上游可用模型列表',
      description:
        '实时从指定代理网关的 /models 接口（或扩展的 listModels）获取可用模型列表；传 refresh: true 可跳过缓存强制刷新。',
      inputSchema: agentToolInputs.provider_models,
      annotations: readOnly,
    },
    (args) => invokeTool(() => client.callAgentTool('provider_models', args)),
  );

  registerTool(
    'session_shares_list',
    {
      title: '查看会话的单会话分享链接',
      description: '列出指定会话当前有效的单会话密码分享记录（不返回密码）。',
      inputSchema: agentToolInputs.session_shares_list,
      annotations: readOnly,
    },
    (args) => invokeTool(() => client.callAgentTool('session_shares_list', args)),
  );

  registerTool(
    'session_send',
    {
      title: '向原会话发送消息',
      description:
        '在用户授权的协作任务中，把文本或图片附件（通过 imagePaths 传本机图片绝对路径，支持跨设备转发）投递到选中的原生 Agent 会话。可传 fromSessionId 和 replyMode。需主动回传时指定 send-back，回执务必用 none。回执代表投递，使用 session_read 查看进展；投递状态不明确时，以同一 requestId 调用 operation_get 核对。',
      inputSchema: mcpSendInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    (args) =>
      invokeTool(async () => {
        const images = await loadSessionSendImages(args.imagePaths, args.images);
        if (!args.text.trim() && !images?.length) {
          throw new PierError('invalid_request', '请填写消息或添加图片。', 400);
        }
        const { imagePaths: _paths, ...payload } = args;
        return client.callAgentTool(
          'session_send',
          { ...payload, images },
          args.fromSessionId === undefined ? process.env.PIER_SESSION_ID : undefined,
        );
      }, args.requestId),
  );

  registerTool(
    'session_fork',
    {
      title: 'Fork 会话并切换模型通道',
      description:
        '保留原会话不变，基于原上下文 Fork 出一个新会话并可选切换到目标代理网关通道（settings.provider）与模型（settings.model）。Codex 支持零消息即时 Fork；Claude Code 需传首条 text。重发沿用同一 requestId 保持幂等。',
      inputSchema: mcpForkInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    (args) =>
      invokeTool(async () => {
        const images = await loadSessionSendImages(args.imagePaths, args.images);
        return client.callAgentTool('session_fork', {
          sessionId: args.sessionId,
          requestId: args.requestId,
          ...(args.text !== undefined && { text: args.text }),
          ...(images?.length && { images }),
          ...(args.settings && { settings: args.settings }),
          ...(args.pierMcp && { pierMcp: args.pierMcp }),
        });
      }, args.requestId),
  );

  registerTool(
    'workspace_session_create',
    {
      title: '在指定设备新建协作会话',
      description:
        '在用户授权的编排或层级派发任务中，在指定在线设备（deviceId 取自 workspace_devices，agent 取自该设备的 creationAgents）上创建原生会话并发送首条任务消息，支持通过 settings 指定 provider 与 model。权限档位无需手动指定：省略 settings.permissionMode 时，服务端按“调用方/主控会话当前有效档位 → 通用只读插件策略 → 工作区全局默认 → 目标运行时原生默认”的顺序解析，并在目标运行时能力目录内对称映射、绝不越权；显式 settings.permissionMode 始终优先且不被降级。若已安装的编排类插件提供专用派发入口，优先使用该入口以自动绑定其上下文与回调。重发时沿用同一 requestId 保持幂等。',
      inputSchema: agentToolInputs.workspace_session_create,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    (args) =>
      invokeTool(() => client.callAgentTool('workspace_session_create', args), args.requestId),
  );

  registerTool(
    'provider_probe',
    {
      title: '验证模型通道或草稿网关连通性',
      description:
        '探测已保存的 providerId 或未保存的草稿网关配置（wireApi + baseUrl + 可选凭据），返回连通状态、延迟与上游 /models 列表。',
      inputSchema: agentToolInputs.provider_probe,
      annotations: readOnly,
    },
    (args) => invokeTool(() => client.callAgentTool('provider_probe', args)),
  );

  registerTool(
    'provider_upsert',
    {
      title: '新增或更新自定义代理模型通道',
      description:
        '新增或更新自定义代理 API 网关配置（默认 verify: true 先向上游验证连通性与鉴权，通过后写入本机 0600 providers.json，绝不修改原生 CLI 配置；推荐使用 apiKeyEnv 引用环境变量；可选传 setDefault: true 同时设为该协议默认网关）。扩展托管通道不可覆盖。',
      inputSchema: agentToolInputs.provider_upsert,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    (args) => invokeTool(() => client.callAgentTool('provider_upsert', args)),
  );

  registerTool(
    'provider_remove',
    {
      title: '删除自定义代理模型通道',
      description: '删除指定 ID 的自定义代理模型通道（内置 native 与扩展通道不可删除）。',
      inputSchema: agentToolInputs.provider_remove,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => invokeTool(() => client.callAgentTool('provider_remove', args)),
  );

  registerTool(
    'session_share_create',
    {
      title: '为单个会话创建密码分享链接',
      description:
        '为指定会话创建隔离的单会话密码分享链接（省略 password 时自动生成 12 位随机密码并返回），访客仅能访问该单个会话。',
      inputSchema: agentToolInputs.session_share_create,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args) => invokeTool(() => client.callAgentTool('session_share_create', args)),
  );

  registerTool(
    'session_share_revoke',
    {
      title: '撤销单会话分享链接',
      description: '立即撤销指定会话的某条分享链接，使访客令牌立即失效。',
      inputSchema: agentToolInputs.session_share_revoke,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => invokeTool(() => client.callAgentTool('session_share_revoke', args)),
  );

  registerTool(
    'operation_get',
    {
      title: '查询发送回执',
      description: '根据业务 requestId 查询服务已登记的操作和原生回执。',
      inputSchema: agentToolInputs.operation_get,
      annotations: readOnly,
    },
    (args) => invokeTool(() => client.callAgentTool('operation_get', args), args.requestId),
  );

  registerRoutingMcpTools(
    (name, config, handler) =>
      registerTool(
        name,
        config as Parameters<typeof registerTool>[1],
        handler as Parameters<typeof registerTool>[2],
      ),
    (fn) => invokeTool(fn as () => Promise<object>),
    (tool, args) => client.callAgentTool(tool, args),
  );

  const pluginToolsReady = (async () => {
    const pluginTools = await callWithRestartBackoff(
      () => client.listPluginAgentTools(access),
      MCP_CONNECT_RETRY_DELAYS_MS,
      signal,
    );
    for (const { access: required, ...descriptor } of pluginTools) {
      const { name } = descriptor;
      if (
        Object.hasOwn(agentToolInputs, name) ||
        calls.has(name) ||
        (access === 'read' && required !== 'read')
      )
        throw new Error('Invalid plugin tool: ' + name);
      tools.push(descriptor as Tool);
      calls.set(name, (args) =>
        invokeTool(
          () => client.callPluginAgentTool(name, args, access, caller),
          typeof args.requestId === 'string' ? args.requestId : undefined,
        ),
      );
    }
  })();
  // Handle startup failure without creating an unhandledRejection while still
  // surfacing genuine daemon/validation errors as non-zero exits.
  pluginToolsReady.catch((error) => {
    if (!signal.aborted) {
      startupError = error;
    }
    void shutdown();
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await pluginToolsReady;
    return { tools };
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    await pluginToolsReady;
    const run = calls.get(params.name);
    if (!run) return result({ error: { code: 'unknown_tool' } }, true);
    return run(params.arguments ?? {});
  });
  server.onclose = () => {
    void shutdown();
  };

  // Wrap transport hooks before stdin enters flowing mode so even bytes pipelined
  // before EOF are tracked as in-flight requests and drained cleanly.
  const originalStart = transport.start.bind(transport);
  transport.start = async () => {
    const originalOnMessage = transport.onmessage;
    transport.onmessage = (message) => {
      if ('id' in message && message.id !== undefined && 'method' in message) {
        inFlightRequestIds.add(String(message.id));
      }
      originalOnMessage?.(message);
    };
    await originalStart();
  };
  const originalSend = transport.send.bind(transport);
  transport.send = (message) => {
    const responseId =
      'id' in message && message.id !== undefined && ('result' in message || 'error' in message)
        ? String(message.id)
        : undefined;
    const sent = originalSend(message);
    if (responseId === undefined) return sent;
    return sent.finally(() => {
      inFlightRequestIds.delete(responseId);
      if (stdinEnded && inFlightRequestIds.size === 0) {
        scheduleDrainCheck();
      }
    });
  };
  await server.connect(transport);
  if (process.stdin.readableEnded || process.stdin.destroyed) {
    stdinEnded = true;
    scheduleDrainCheck();
  }
  await done;
  if (startupError !== undefined) {
    throw startupError;
  }
}
