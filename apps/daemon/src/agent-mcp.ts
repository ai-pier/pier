import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  PierError,
  replyImageLimits,
  type PierMcpAccess,
  type PierMcpToolsMode,
} from '@ai-pier/core/mcp-contracts';
import { PierClient } from '@ai-pier/sdk/local';
import {
  META_TOOL_NAMES,
  buildMcpToolCatalog,
  resolveCoreToolExposure,
  resolvePluginToolExposure,
  type McpSessionScope,
  type McpToolCatalog,
  type RegisteredMcpTool,
} from './agent-mcp-catalog.ts';
import { loadSessionSendImages } from './agent-mcp-images.ts';
import {
  MCP_CONNECT_RETRY_DELAYS_MS,
  callWithRestartBackoff,
  formatMcpResult as result,
  invokeMcpCall as invoke,
} from './agent-mcp-invoke.ts';
import { agentToolInputs, readTools } from './agent-tools.ts';
import { registerRoutingMcpTools } from './routing/agent-tools.ts';
import { imagesSchema } from './reply-schemas.ts';

export { callWithRestartBackoff, isLocalConnectionRefused } from './agent-mcp-invoke.ts';

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const mcpSendInput = agentToolInputs.session_send.extend({
  text: z.string().max(64_000).default(''),
  imagePaths: z
    .array(z.string().min(1).max(4096))
    .max(replyImageLimits.count)
    .optional()
    .describe('本机图片路径'),
  images: imagesSchema,
  settings: agentToolInputs.session_send.shape.settings,
});

const mcpForkInput = z.strictObject({
  sessionId: agentToolInputs.session_fork.shape.sessionId,
  requestId: agentToolInputs.session_fork.shape.requestId,
  text: z.string().max(64_000).optional(),
  imagePaths: z.array(z.string().min(1).max(4096)).max(replyImageLimits.count).optional(),
  images: imagesSchema,
  settings: agentToolInputs.session_fork.shape.settings,
  pierMcp: agentToolInputs.session_fork.shape.pierMcp,
});

/** Hosts and authentication live in the same PierClient used by the CLI and Web. stdout belongs to MCP. */
export async function serveAgentMcp(
  baseUrl: string,
  openLocalClient: () => PierClient,
  access: PierMcpAccess,
  toolsMode: PierMcpToolsMode = 'compact',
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
  const entries: RegisteredMcpTool[] = [];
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
    entries.push({
      exposure: resolveCoreToolExposure(name),
      origin: 'core',
      access: readTools.has(name) ? 'read' : 'read-write',
      tool: {
        ...config,
        name,
        inputSchema: z.toJSONSchema(config.inputSchema, {
          target: 'draft-7',
          io: 'input',
        }) as Tool['inputSchema'],
      },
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
      description: '列出工作区设备与在线状态。',
      inputSchema: agentToolInputs.workspace_devices,
      annotations: readOnly,
    },
    (args) => invokeTool(() => client.callAgentTool('workspace_devices', args)),
  );
  registerTool(
    'sessions_find',
    {
      title: '查找会话',
      description: '检索会话（支持 scope="all"/content/meta）。',
      inputSchema: agentToolInputs.sessions_find,
      annotations: readOnly,
    },
    (args) => invokeTool(() => client.callAgentTool('sessions_find', args)),
  );

  registerTool(
    'session_read',
    {
      title: '读取原会话',
      description: '读取会话最近轮次与状态。',
      inputSchema: agentToolInputs.session_read,
      annotations: readOnly,
    },
    (args) => invokeTool(() => client.callAgentTool('session_read', args)),
  );

  registerTool(
    'session_wait',
    {
      title: '等待会话状态',
      description: '等待会话到达 until 状态。',
      inputSchema: agentToolInputs.session_wait,
      annotations: readOnly,
    },
    (args) => invokeTool(() => client.callAgentTool('session_wait', args)),
  );

  registerTool(
    'providers_list',
    {
      title: '列出模型通道',
      description: '列出可用模型通道与默认网关。',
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
      description: '向会话发文本或图片（imagePaths）。',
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
      title: 'Fork 会话',
      description: 'Fork 会话并可切通道/模型。',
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
      title: '在指定设备新建会话',
      description: '在指定设备新建会话并发首条消息。',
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
      title: '查询操作回执',
      description: '按 requestId 查操作回执。',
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

  const invokeRegisteredTool = (
    name: string,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> => {
    const run = calls.get(name);
    if (!run) return Promise.resolve(result({ error: { code: 'unknown_tool' } }, true));
    return run(args);
  };

  const callerSessionId = caller?.sessionId?.trim() || undefined;
  const resolveSessionScope = async (): Promise<McpSessionScope> => {
    if (credential !== undefined || toolsMode !== 'compact' || !callerSessionId) {
      return 'workspace';
    }
    try {
      const topology = await callWithRestartBackoff(
        () => client.readSessionTopology({ sessionIds: [callerSessionId], signal }),
        MCP_CONNECT_RETRY_DELAYS_MS,
        signal,
      );
      const info = topology.items[callerSessionId];
      if (info && (Boolean(info.groupId) || Boolean(info.role))) {
        return 'grouped';
      }
      return 'standalone';
    } catch (error) {
      if (signal.aborted) throw error;
      process.stderr.write(
        `[pier-mcp] session topology probe degraded: ${error instanceof Error ? error.name : 'unknown'}\n`,
      );
      return 'workspace';
    }
  };

  let currentSessionScope: McpSessionScope = 'workspace';
  let currentCatalog: McpToolCatalog | undefined;

  const buildCatalog = (sessionScope: McpSessionScope): McpToolCatalog => {
    currentSessionScope = sessionScope;
    const catalog = buildMcpToolCatalog(entries, {
      toolsMode,
      access,
      restricted: credential !== undefined,
      sessionScope,
      invokeTarget: invokeRegisteredTool,
      formatResult: result,
    });
    currentCatalog = catalog;
    return catalog;
  };

  const pluginToolsReady: Promise<McpToolCatalog> = (async () => {
    const pluginTools = await callWithRestartBackoff(
      () => client.listPluginAgentTools(access),
      MCP_CONNECT_RETRY_DELAYS_MS,
      signal,
    );
    for (const { access: required, exposure, ...descriptor } of pluginTools) {
      const { name } = descriptor;
      if (
        Object.hasOwn(agentToolInputs, name) ||
        META_TOOL_NAMES.has(name) ||
        calls.has(name) ||
        (access === 'read' && required !== 'read')
      )
        throw new Error('Invalid plugin tool: ' + name);
      entries.push({
        exposure: resolvePluginToolExposure(exposure),
        origin: 'plugin',
        access: required,
        tool: descriptor as Tool,
      });
      calls.set(name, (args) =>
        invokeTool(
          () => client.callPluginAgentTool(name, args, access, caller),
          typeof args.requestId === 'string' ? args.requestId : undefined,
        ),
      );
    }
    const sessionScope = await resolveSessionScope();
    return buildCatalog(sessionScope);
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
    let catalog = await pluginToolsReady;
    if (
      credential === undefined &&
      toolsMode === 'compact' &&
      callerSessionId &&
      currentSessionScope === 'standalone'
    ) {
      const refreshedScope = await resolveSessionScope();
      if (refreshedScope !== currentSessionScope) {
        catalog = buildCatalog(refreshedScope);
      }
    }
    return { tools: catalog.exposedTools };
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const catalog = (await pluginToolsReady) && (currentCatalog ?? (await pluginToolsReady));
    const run = catalog.metaCalls.get(params.name) ?? calls.get(params.name);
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
