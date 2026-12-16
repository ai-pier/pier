import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PierError, type Session } from '@ai-pier/core';
import type { PierPluginDeviceInfo, PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  filesLimits,
  type FileSearchMode,
  type FilesContextResponse,
  type FilesPluginOptions,
  type FilesReadResponse,
  type FilesSearchResponse,
  type FilesStatResponse,
  type FilesTargetQuery,
  type FilesTreeResponse,
  type FilesWriteInput,
  type FilesWriteResponse,
  type NodeListDirResult,
  type NodeReadFileResult,
  type NodeSearchFilesResult,
  type NodeStatResult,
  type NodeWriteFileResult,
} from './model.ts';
import { filesTools } from './tools.ts';

interface ResolvedTarget {
  sessionId?: string;
  deviceId: string;
  deviceName: string;
  local: boolean;
  online: boolean;
  pluginAvailable: boolean;
  root: string;
  passRequestToRpc: boolean;
}

function resolveNumericOption(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Invalid files plugin option: ${name}`);
  }
  return Math.floor(value);
}

function setSecurityHeaders(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store');
  reply.header('X-Content-Type-Options', 'nosniff');
}

function parseBoundedQueryInt(
  raw: unknown,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const parsed = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new PierError('invalid_request', `查询参数 ${name} 必须在 ${min} 到 ${max} 之间。`, 400);
  }
  return Math.trunc(parsed);
}

function hasFilesPlugin(device: PierPluginDeviceInfo): boolean {
  if (device.local) return true;
  return device.plugins.some((entry) => entry.id === 'files');
}

export function registerFilesServer(
  host: PierPluginServerHost,
  options: FilesPluginOptions = {},
): void {
  for (const tool of filesTools) {
    host.registerAgentTool(tool);
  }

  const maxReadBytes = resolveNumericOption(
    options.maxReadBytes ?? host.options.maxReadBytes,
    filesLimits.defaultMaxReadBytes,
    1024,
    filesLimits.maxConfigurableReadBytes,
    'maxReadBytes',
  );
  const rpcTimeoutMs = resolveNumericOption(
    options.rpcTimeoutMs ?? host.options.rpcTimeoutMs,
    30_000,
    1_000,
    120_000,
    'rpcTimeoutMs',
  );

  async function findSessionById(sessionId: string): Promise<Session | undefined> {
    const catalog = await host.listSessions();
    const fromCatalog = catalog.sessions.find((item) => item.id === sessionId);
    if (fromCatalog) return fromCatalog;
    try {
      const detail = await host.readSessionConfiguration(sessionId);
      return detail.session;
    } catch (err) {
      if (err instanceof PierError && err.status === 404) {
        return undefined;
      }
      throw err;
    }
  }

  async function resolveTarget(
    req: FastifyRequest,
    query: FilesTargetQuery,
    mode: 'read' | 'write',
  ): Promise<ResolvedTarget> {
    const principal = host.getRequestPrincipal(req);
    if (!principal) {
      throw new PierError('files_access_denied', '文件操作仅限已认证用户访问。', 403);
    }

    const sessionId = query.sessionId?.trim();
    if (sessionId) {
      const action = mode === 'write' ? 'reply' : 'read';
      const allowed = await host.authorizeSession(req, action, sessionId);
      if (!allowed) {
        throw new PierError(
          'files_access_denied',
          mode === 'write'
            ? '无权修改该会话工作区的文件（需要 reply 或管理员权限）。'
            : '无权读取该会话工作区的文件。',
          403,
        );
      }

      const session = await findSessionById(sessionId);
      if (!session) {
        throw new PierError('session_not_found', `未找到目标会话：${sessionId}`, 404);
      }
      const root = session.cwd?.trim();
      if (!root) {
        throw new PierError('invalid_root', '目标会话未绑定有效工作目录。', 400);
      }

      const devices = await host.listDevices();
      const targetDeviceId = session.device?.id;
      const device = targetDeviceId
        ? devices.find((item) => item.id === targetDeviceId)
        : devices.find((item) => item.local);

      if (!device) {
        throw new PierError('device_not_found', '会话所属设备不存在或尚未注册。', 404);
      }
      if (!device.online) {
        throw new PierError('device_offline', `目标设备当前离线：${device.name}`, 503);
      }

      return {
        sessionId,
        deviceId: device.id,
        deviceName: device.name,
        local: device.local,
        online: device.online,
        pluginAvailable: hasFilesPlugin(device),
        root,
        passRequestToRpc: false,
      };
    }

    const explicitRoot = query.root?.trim();
    if (!explicitRoot) {
      throw new PierError('invalid_request', '必须提供 sessionId 或已授权的 root 路径。', 400);
    }

    const devices = await host.listDevices({ request: req });
    const requestedDeviceId = query.deviceId?.trim();
    const device = requestedDeviceId
      ? devices.find((item) => item.id === requestedDeviceId)
      : devices.find((item) => item.local);

    if (!device) {
      if (principal.role !== 'admin') {
        throw new PierError('files_access_denied', '无权访问目标设备的文件系统。', 403);
      }
      throw new PierError('device_not_found', '目标设备不存在。', 404);
    }
    if (!device.online) {
      throw new PierError('device_offline', `目标设备当前离线：${device.name}`, 503);
    }

    const resourceAllowed = await host.authorizeResource(req, mode === 'write' ? 'write' : 'read', {
      type: 'files-root',
      id: `${device.id}:${explicitRoot}`,
      ...(device.ownerId && { ownerId: device.ownerId }),
    });
    if (!resourceAllowed) {
      throw new PierError('files_access_denied', '无权访问目标根目录。', 403);
    }

    return {
      deviceId: device.id,
      deviceName: device.name,
      local: device.local,
      online: device.online,
      pluginAvailable: hasFilesPlugin(device),
      root: explicitRoot,
      passRequestToRpc: true,
    };
  }

  async function callNode<TResult>(
    req: FastifyRequest,
    target: ResolvedTarget,
    method: string,
    params: Record<string, unknown>,
  ): Promise<TResult> {
    if (!target.pluginAvailable) {
      throw new PierError(
        'plugin_unavailable_on_device',
        `目标设备（${target.deviceName}）未启用 @ai-pier/plugin-files 插件。`,
        501,
      );
    }
    return host.callDevicePlugin<TResult>(target.deviceId, 'files', method, params, {
      ...(target.passRequestToRpc && { request: req }),
      timeoutMs: rpcTimeoutMs,
    });
  }

  const baseTargetQueryProperties = {
    sessionId: { type: 'string', minLength: 1, maxLength: 200 },
    deviceId: { type: 'string', minLength: 1, maxLength: 128 },
    root: { type: 'string', minLength: 1, maxLength: filesLimits.maxPathChars },
  };

  host.registerRoutes(
    (rawApi) => {
      const api = rawApi as FastifyInstance;

      api.get<{ Querystring: FilesTargetQuery }>(
        '/plugins/files/context',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: baseTargetQueryProperties,
            },
          },
        },
        async (req, reply): Promise<FilesContextResponse> => {
          const target = await resolveTarget(req, req.query, 'read');
          const principal = host.getRequestPrincipal(req);
          let canWrite = false;
          if (principal?.role === 'admin') {
            canWrite = true;
          } else if (target.sessionId) {
            canWrite = await host.authorizeSession(req, 'reply', target.sessionId);
          } else {
            canWrite = await host.authorizeResource(req, 'write', {
              type: 'files-root',
              id: `${target.deviceId}:${target.root}`,
            });
          }

          let canonicalRoot = target.root;
          if (target.pluginAvailable) {
            try {
              const rootStat = await callNode<NodeStatResult>(req, target, 'stat', {
                root: target.root,
                path: '',
                maxBytes: maxReadBytes,
              });
              canonicalRoot = rootStat.root;
            } catch {
              /* Keep declared root if stat fails; subsequent tree/read returns structured error. */
            }
          }

          setSecurityHeaders(reply);
          return {
            ...(target.sessionId && { sessionId: target.sessionId }),
            deviceId: target.deviceId,
            deviceName: target.deviceName,
            local: target.local,
            online: target.online,
            root: canonicalRoot,
            canWrite,
            maxReadBytes,
            pluginAvailable: target.pluginAvailable,
          };
        },
      );

      api.get<{
        Querystring: FilesTargetQuery & {
          path?: string;
          depth?: string;
          maxEntries?: string;
        };
      }>(
        '/plugins/files/tree',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ...baseTargetQueryProperties,
                path: { type: 'string', maxLength: filesLimits.maxPathChars },
                depth: { type: 'string', pattern: '^[0-9]{1,3}$' },
                maxEntries: { type: 'string', pattern: '^[0-9]{1,5}$' },
              },
            },
          },
        },
        async (req, reply): Promise<FilesTreeResponse> => {
          const depth = parseBoundedQueryInt(req.query.depth, 'depth', 1, filesLimits.maxTreeDepth);
          const maxEntries = parseBoundedQueryInt(
            req.query.maxEntries,
            'maxEntries',
            1,
            filesLimits.maxEntriesCeiling,
          );
          const target = await resolveTarget(req, req.query, 'read');
          const result = await callNode<NodeListDirResult>(req, target, 'listDir', {
            root: target.root,
            ...(req.query.path !== undefined && { path: req.query.path }),
            ...(depth !== undefined && { depth }),
            ...(maxEntries !== undefined && { maxEntries }),
          });
          setSecurityHeaders(reply);
          return {
            ...result,
            deviceId: target.deviceId,
            deviceName: target.deviceName,
            local: target.local,
          };
        },
      );

      api.get<{ Querystring: FilesTargetQuery & { path?: string } }>(
        '/plugins/files/stat',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ...baseTargetQueryProperties,
                path: { type: 'string', maxLength: filesLimits.maxPathChars },
              },
            },
          },
        },
        async (req, reply): Promise<FilesStatResponse> => {
          const target = await resolveTarget(req, req.query, 'read');
          const result = await callNode<NodeStatResult>(req, target, 'stat', {
            root: target.root,
            path: req.query.path ?? '',
            maxBytes: maxReadBytes,
          });
          setSecurityHeaders(reply);
          return {
            ...result,
            deviceId: target.deviceId,
            deviceName: target.deviceName,
            local: target.local,
          };
        },
      );

      api.get<{ Querystring: FilesTargetQuery & { path: string } }>(
        '/plugins/files/read',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              required: ['path'],
              properties: {
                ...baseTargetQueryProperties,
                path: { type: 'string', minLength: 1, maxLength: filesLimits.maxPathChars },
              },
            },
          },
        },
        async (req, reply): Promise<FilesReadResponse> => {
          const target = await resolveTarget(req, req.query, 'read');
          const result = await callNode<NodeReadFileResult>(req, target, 'readFile', {
            root: target.root,
            path: req.query.path,
            maxBytes: maxReadBytes,
          });
          setSecurityHeaders(reply);
          return {
            ...result,
            deviceId: target.deviceId,
            deviceName: target.deviceName,
            local: target.local,
          };
        },
      );

      api.put<{ Body: FilesWriteInput }>(
        '/plugins/files/write',
        {
          bodyLimit: maxReadBytes * 2 + 65_536,
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['path', 'content'],
              properties: {
                ...baseTargetQueryProperties,
                path: { type: 'string', minLength: 1, maxLength: filesLimits.maxPathChars },
                content: { type: 'string' },
                expectedMtimeMs: { type: 'number', minimum: 0 },
                createParents: { type: 'boolean' },
              },
            },
          },
        },
        async (req, reply): Promise<FilesWriteResponse> => {
          const target = await resolveTarget(req, req.body, 'write');
          const result = await callNode<NodeWriteFileResult>(req, target, 'writeFile', {
            root: target.root,
            path: req.body.path,
            content: req.body.content,
            ...(req.body.expectedMtimeMs !== undefined && {
              expectedMtimeMs: req.body.expectedMtimeMs,
            }),
            ...(req.body.createParents !== undefined && {
              createParents: req.body.createParents,
            }),
            maxBytes: maxReadBytes,
          });

          const principal = host.getRequestPrincipal(req);
          try {
            host.emitPluginEvent({
              type: 'file.written',
              resourceId: result.relPath,
              ...(target.sessionId && { sessionId: target.sessionId }),
              ...(principal?.id && { ownerId: principal.id }),
              payload: {
                deviceId: target.deviceId,
                relPath: result.relPath,
                size: result.size,
                mtimeMs: result.mtimeMs,
              },
            });
          } catch {
            /* Ignore event emission errors during server shutdown. */
          }

          setSecurityHeaders(reply);
          return {
            ...result,
            deviceId: target.deviceId,
            deviceName: target.deviceName,
            local: target.local,
          };
        },
      );

      api.get<{
        Querystring: FilesTargetQuery & {
          query: string;
          mode?: FileSearchMode;
          limit?: string;
          path?: string;
        };
      }>(
        '/plugins/files/search',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              required: ['query'],
              properties: {
                ...baseTargetQueryProperties,
                query: {
                  type: 'string',
                  minLength: 1,
                  maxLength: filesLimits.maxSearchQueryChars,
                },
                mode: { type: 'string', enum: ['name', 'content', 'all'] },
                limit: { type: 'string', pattern: '^[0-9]{1,4}$' },
                path: { type: 'string', maxLength: filesLimits.maxPathChars },
              },
            },
          },
        },
        async (req, reply): Promise<FilesSearchResponse> => {
          const limit = parseBoundedQueryInt(
            req.query.limit,
            'limit',
            1,
            filesLimits.maxSearchLimit,
          );
          const target = await resolveTarget(req, req.query, 'read');
          const result = await callNode<NodeSearchFilesResult>(req, target, 'searchFiles', {
            root: target.root,
            query: req.query.query,
            ...(req.query.mode && { mode: req.query.mode }),
            ...(limit !== undefined && { limit }),
            ...(req.query.path !== undefined && { path: req.query.path }),
          });
          setSecurityHeaders(reply);
          return {
            ...result,
            deviceId: target.deviceId,
            deviceName: target.deviceName,
            local: target.local,
          };
        },
      );
    },
    { allowUserPrincipals: true },
  );
}
