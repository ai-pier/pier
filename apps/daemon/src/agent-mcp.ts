import { open, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { PierError, replyImageLimits, type PierMcpAccess, type ReplyImage } from '@ai-pier/core';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { agentToolInputs } from './agent-tools.ts';
import { imagesSchema } from './device-wire.ts';
import { rasterType } from './raster.ts';

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const mcpSendInput = z.strictObject({
  sessionId: agentToolInputs.session_send.shape.sessionId,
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
  requestId: agentToolInputs.session_send.shape.requestId,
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

function supportedReplyMediaType(
  mediaType: ReturnType<typeof rasterType>,
): mediaType is ReplyImage['mediaType'] {
  return (
    mediaType === 'image/png' ||
    mediaType === 'image/jpeg' ||
    mediaType === 'image/webp' ||
    mediaType === 'image/gif'
  );
}

async function readLocalImageFile(filePath: string): Promise<{ image: ReplyImage; bytes: number }> {
  if (!isAbsolute(filePath)) {
    throw new PierError('invalid_request', '图片路径必须是绝对路径。', 400);
  }
  let preInfo;
  try {
    preInfo = await stat(filePath);
  } catch {
    throw new PierError('invalid_image', '图片文件不存在或不可访问。', 400);
  }
  if (!preInfo.isFile()) {
    throw new PierError('invalid_image', '图片路径必须指向普通文件。', 400);
  }
  if (preInfo.size === 0) {
    throw new PierError('invalid_image', '图片文件为空。', 400);
  }
  if (preInfo.size > replyImageLimits.bytesPerImage) {
    throw new PierError('image_too_large', '图片超过大小限制。', 413);
  }
  const handle = await open(filePath, 'r');
  let bytes: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new PierError('invalid_image', '图片路径必须指向普通文件。', 400);
    }
    if (info.size > replyImageLimits.bytesPerImage) {
      throw new PierError('image_too_large', '图片超过大小限制。', 413);
    }
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  if (!bytes.length) {
    throw new PierError('invalid_image', '图片文件为空。', 400);
  }
  if (bytes.length > replyImageLimits.bytesPerImage) {
    throw new PierError('image_too_large', '图片超过大小限制。', 413);
  }
  const mediaType = rasterType(bytes);
  if (!supportedReplyMediaType(mediaType)) {
    throw new PierError('invalid_image', '仅支持 PNG、JPEG、WebP 或 GIF 图片文件。', 400);
  }
  return {
    image: { mediaType, data: bytes.toString('base64') },
    bytes: bytes.length,
  };
}

async function loadSessionSendImages(
  imagePaths?: readonly string[],
  inlineImages?: readonly ReplyImage[],
): Promise<ReplyImage[] | undefined> {
  const pathCount = imagePaths?.length ?? 0;
  const inlineCount = inlineImages?.length ?? 0;
  if (!pathCount && !inlineCount) return undefined;
  if (pathCount + inlineCount > replyImageLimits.count) {
    throw new PierError('invalid_request', `单次最多附带 ${replyImageLimits.count} 张图片。`, 400);
  }
  const resolved: ReplyImage[] = [];
  let totalBytes = 0;
  for (const filePath of imagePaths ?? []) {
    const { image, bytes } = await readLocalImageFile(filePath);
    totalBytes += bytes;
    if (totalBytes > replyImageLimits.totalBytes) {
      throw new PierError('image_too_large', '图片总大小超过限制。', 413);
    }
    resolved.push(image);
  }
  for (const image of inlineImages ?? []) {
    const approxBytes = Math.ceil((image.data.length * 3) / 4);
    if (approxBytes > replyImageLimits.bytesPerImage + 4) {
      throw new PierError('image_too_large', '图片超过大小限制。', 413);
    }
    totalBytes += approxBytes;
    if (totalBytes > replyImageLimits.totalBytes + 16) {
      throw new PierError('image_too_large', '图片总大小超过限制。', 413);
    }
    resolved.push(image);
  }
  return resolved;
}

function result(data: object, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: { ...data },
    ...(isError && { isError: true }),
  };
}
async function invoke(call: () => Promise<object>, operationId?: string): Promise<CallToolResult> {
  try {
    return result(await call());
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
export async function serveAgentMcp(client: PierClient, access: PierMcpAccess): Promise<void> {
  const server = new McpServer({ name: 'ai-pier', version: '0.1.0' });
  server.registerTool(
    'workspace_devices',
    {
      title: '查看工作区设备',
      description:
        '列出同一配对工作区的中心和采集设备，包括设备 ID、名称、在线状态与已发布会话数。按设备查看会话时，把该 ID 传给 sessions_find。重复查询可传 ifRevision。',
      inputSchema: agentToolInputs.workspace_devices,
      annotations: readOnly,
    },
    (args) => invoke(() => client.callAgentTool('workspace_devices', args)),
  );
  server.registerTool(
    'sessions_find',
    {
      title: '查找会话',
      description:
        '检索工作区各设备已发布的原生会话目录。deviceId 取自 workspace_devices。支持按 Agent、标题、项目路径和会话 ID 检索，空查询列出最近的会话。继续分页沿用原条件和 nextCursor。缓存了同一页结果时可传 ifRevision。用 sessions[].id 读取或续聊，条目未带 device 时来源为汇总中心。',
      inputSchema: agentToolInputs.sessions_find,
      annotations: readOnly,
    },
    (args) => invoke(() => client.callAgentTool('sessions_find', args)),
  );

  server.registerTool(
    'session_read',
    {
      title: '读取原会话',
      description:
        '读取原会话最近的对话轮次和执行状态；传上次相同窗口的 revision 可确认内容是否变化。',
      inputSchema: agentToolInputs.session_read,
      annotations: readOnly,
    },
    (args) => invoke(() => client.callAgentTool('session_read', args)),
  );

  server.registerTool(
    'session_wait',
    {
      title: '等待会话到达目标状态',
      description:
        '基于服务端原生事件流等待指定会话到达目标状态（turn_end、idle、approval、any_change），无需轮询 session_read。超时返回 timedOut: true 及最新 cursor，可用于下一轮续等。',
      inputSchema: agentToolInputs.session_wait,
      annotations: readOnly,
    },
    (args) => invoke(() => client.callAgentTool('session_wait', args)),
  );

  server.registerTool(
    'providers_list',
    {
      title: '列出可用模型通道与代理网关',
      description:
        '列出内置原生通道、已安装插件扩展通道及本机自定义代理 API 网关（绝不返回明文 API Key）。可按 agent 或 wireApi 过滤。',
      inputSchema: agentToolInputs.providers_list,
      annotations: readOnly,
    },
    (args) => invoke(() => client.callAgentTool('providers_list', args)),
  );

  server.registerTool(
    'provider_models',
    {
      title: '拉取通道上游可用模型列表',
      description:
        '实时从指定代理网关的 /models 接口（或扩展的 listModels）获取可用模型列表；传 refresh: true 可跳过缓存强制刷新。',
      inputSchema: agentToolInputs.provider_models,
      annotations: readOnly,
    },
    (args) => invoke(() => client.callAgentTool('provider_models', args)),
  );

  server.registerTool(
    'session_shares_list',
    {
      title: '查看会话的单会话分享链接',
      description: '列出指定会话当前有效的单会话密码分享记录（不返回密码）。',
      inputSchema: agentToolInputs.session_shares_list,
      annotations: readOnly,
    },
    (args) => invoke(() => client.callAgentTool('session_shares_list', args)),
  );

  server.registerTool(
    'matters_list',
    {
      title: '列出多级事项分组',
      description: '列出工作区中的多级事项分组树（与独立会话平级存在，支持按 parentId 筛选）。',
      inputSchema: agentToolInputs.matters_list,
      annotations: readOnly,
    },
    (args) => invoke(() => client.callAgentTool('matters_list', args)),
  );

  server.registerTool(
    'matter_context',
    {
      title: '按需拉取事项上下文、继承记忆与托管进度',
      description:
        '按需读取指定事项（或当前会话所属事项）的父子层级、继承共享记忆、会话花名册与托管任务。先用 onlyActive、query、includeDescendants 筛选，再深读相关或有新进展的会话。',
      inputSchema: agentToolInputs.matter_context,
      annotations: readOnly,
    },
    (args) => invoke(() => client.callAgentTool('matter_context', args)),
  );

  if (access === 'read-write') {
    server.registerTool(
      'session_send',
      {
        title: '向原会话发送消息',
        description:
          '在用户授权的协作任务中，把文本或图片附件（通过 imagePaths 传本机图片绝对路径，支持跨设备转发）投递到选中的原生 Agent 会话。请描述问题、所需产出和发送方上下文。回执代表投递，使用 session_read 查看进展；投递状态不明确时，以同一 requestId 调用 operation_get 核对。',
        inputSchema: mcpSendInput,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      (args) =>
        invoke(async () => {
          const images = await loadSessionSendImages(args.imagePaths, args.images);
          if (!args.text.trim() && !images?.length) {
            throw new PierError('invalid_request', '请填写消息或添加图片。', 400);
          }
          return client.callAgentTool('session_send', {
            sessionId: args.sessionId,
            text: args.text,
            requestId: args.requestId,
            ...(images?.length && { images }),
            ...(args.settings && { settings: args.settings }),
          });
        }, args.requestId),
    );

    server.registerTool(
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
        invoke(async () => {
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

    server.registerTool(
      'workspace_session_create',
      {
        title: '在指定设备新建协作会话',
        description:
          '在用户授权的编排或层级派发任务中，在指定在线设备（deviceId 取自 workspace_devices，agent 取自该设备的 creationAgents）上创建原生会话并发送首条任务消息，支持通过 settings 指定 provider 与 model。重发时沿用同一 requestId 保持幂等。',
        inputSchema: agentToolInputs.workspace_session_create,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      (args) =>
        invoke(() => client.callAgentTool('workspace_session_create', args), args.requestId),
    );

    server.registerTool(
      'provider_probe',
      {
        title: '验证模型通道或草稿网关连通性',
        description:
          '探测已保存的 providerId 或未保存的草稿网关配置（wireApi + baseUrl + 可选凭据），返回连通状态、延迟与上游 /models 列表。',
        inputSchema: agentToolInputs.provider_probe,
        annotations: readOnly,
      },
      (args) => invoke(() => client.callAgentTool('provider_probe', args)),
    );

    server.registerTool(
      'provider_upsert',
      {
        title: '新增或更新自定义代理模型通道',
        description:
          '新增或更新自定义代理 API 网关配置（默认 verify: true 先向上游验证连通性与鉴权，通过后写入本机 0600 providers.json，绝不修改原生 CLI 配置；推荐使用 apiKeyEnv 引用环境变量）。扩展托管通道不可覆盖。',
        inputSchema: agentToolInputs.provider_upsert,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      (args) => invoke(() => client.callAgentTool('provider_upsert', args)),
    );

    server.registerTool(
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
      (args) => invoke(() => client.callAgentTool('provider_remove', args)),
    );

    server.registerTool(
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
      (args) => invoke(() => client.callAgentTool('session_share_create', args)),
    );

    server.registerTool(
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
      (args) => invoke(() => client.callAgentTool('session_share_revoke', args)),
    );

    server.registerTool(
      'operation_get',
      {
        title: '查询发送回执',
        description: '根据业务 requestId 查询服务已登记的操作和原生回执。',
        inputSchema: agentToolInputs.operation_get,
        annotations: readOnly,
      },
      (args) => invoke(() => client.callAgentTool('operation_get', args), args.requestId),
    );

    server.registerTool(
      'matter_create',
      {
        title: '创建事项或子事项分组',
        description:
          '在根层或指定 parentId 下新建多级事项分组，支持配置自动推进轮次上限和自动唤醒策略。',
        inputSchema: agentToolInputs.matter_create,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      (args) => invoke(() => client.callAgentTool('matter_create', args)),
    );

    server.registerTool(
      'matter_session_note',
      {
        title: '更新事项会话索引',
        description:
          '深读或验收后回写短摘要、标签和工作状态。非空摘要默认使用当前会话更新时间，空摘要清除水位，空数组清除标签。仅写事项库。',
        inputSchema: agentToolInputs.matter_session_note,
        annotations: {
          readOnlyHint: false,
          idempotentHint: true,
          destructiveHint: false,
          openWorldHint: false,
        },
      },
      (args) => invoke(() => client.callAgentTool('matter_session_note', args)),
    );

    server.registerTool(
      'matter_memory_upsert',
      {
        title: '沉淀或更新事项共享记忆',
        description:
          '将已确认的项目目标、仓库规范、架构决策或阶段结论按 key 写入事项共享记忆，供同组及下级子事项会话按需继承读取。',
        inputSchema: agentToolInputs.matter_memory_upsert,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (args) => invoke(() => client.callAgentTool('matter_memory_upsert', args)),
    );

    server.registerTool(
      'matter_memory_delete',
      {
        title: '删除事项记忆条目',
        description: '删除事项中已过时的指定 key 共享记忆条目。',
        inputSchema: agentToolInputs.matter_memory_delete,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (args) => invoke(() => client.callAgentTool('matter_memory_delete', args)),
    );

    server.registerTool(
      'matter_dispatch',
      {
        title: '非阻塞派发事项子会话（支持多层递归托管）',
        description:
          '独立交付必须派发正式事项子会话，禁止用原生 subagent 替代。默认继承主控运行时、设备、工作目录及兼容配置，仅按用户要求或任务特长切换。childRole 可设 coordinator。完成后回调主控验收。',
        inputSchema: agentToolInputs.matter_dispatch,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      (args) => invoke(() => client.callAgentTool('matter_dispatch', args), args.requestId),
    );

    server.registerTool(
      'matter_delegate',
      {
        title: '管理托管关系、验收收口或转交负责人',
        description:
          '将已有会话纳入主控会话关注列表，或更新已有托管单（如验收通过设 status="completed"、恢复人工暂停设 status="active"、或传新的 supervisorSessionId 转交负责人）。强制 DAG 无环校验。',
        inputSchema: agentToolInputs.matter_delegate,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (args) => invoke(() => client.callAgentTool('matter_delegate', args)),
    );

    server.registerTool(
      'matter_escalate',
      {
        title: '升级卡点至人工「待介入」或上级主控',
        description:
          '当遇到需求/架构拍板、高风险外部授权或无法自主解决的卡点时，整理背景原因与建议选项并升级；toHuman=true（默认）直接浮到工作台「待介入」等待人工处理。',
        inputSchema: agentToolInputs.matter_escalate,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      (args) => invoke(() => client.callAgentTool('matter_escalate', args)),
    );
  }
  await server.connect(new StdioServerTransport());
}
