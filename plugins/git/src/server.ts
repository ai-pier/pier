import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PierError, type Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  gitLimits,
  type GitCommitRequestBody,
  type GitCommitResult,
  type GitDiffResult,
  type GitLogResult,
  type GitPluginOptions,
  type GitStageRequestBody,
  type GitStageResult,
  type GitStatusResult,
} from './model.ts';
import { gitTools } from './tools.ts';

const sessionIdSchema = { type: 'string', minLength: 1, maxLength: 200 };
const boolFlagSchema = { type: 'string', enum: ['0', '1', 'true', 'false'] };

function parseBoolFlag(raw?: string): boolean {
  return raw === '1' || raw === 'true';
}

function setSecurityHeaders(reply: FastifyReply) {
  reply.header('Cache-Control', 'no-store');
  reply.header('X-Content-Type-Options', 'nosniff');
}

function resolveRpcTimeoutMs(optionVal: unknown, hostVal: unknown): number {
  const candidate = optionVal ?? hostVal;
  if (candidate === undefined) return 30_000;
  if (
    typeof candidate !== 'number' ||
    !Number.isFinite(candidate) ||
    candidate < 500 ||
    candidate > 300_000
  ) {
    throw new Error('Invalid git plugin option: rpcTimeoutMs');
  }
  return Math.floor(candidate);
}

function resolveMaxDiffBytes(optionVal: unknown, hostVal: unknown): number | undefined {
  const candidate = optionVal ?? hostVal;
  if (candidate === undefined) return undefined;
  if (
    typeof candidate !== 'number' ||
    !Number.isFinite(candidate) ||
    candidate < 4096 ||
    candidate > gitLimits.maxFullDiffBytes
  ) {
    throw new Error('Invalid git plugin option: maxDiffBytes');
  }
  return Math.floor(candidate);
}

export function registerGitServer(
  host: PierPluginServerHost,
  options: GitPluginOptions = {},
): void {
  const rpcTimeoutMs = resolveRpcTimeoutMs(options.rpcTimeoutMs, host.options.rpcTimeoutMs);
  const configuredMaxDiffBytes = resolveMaxDiffBytes(
    options.maxDiffBytes,
    host.options.maxDiffBytes,
  );

  for (const tool of gitTools) {
    host.registerAgentTool(tool);
  }

  let cachedLocalDeviceId: string | undefined;

  async function resolveLocalDeviceId(): Promise<string> {
    if (cachedLocalDeviceId) return cachedLocalDeviceId;
    const devices = await host.listDevices();
    const local = devices.find((device) => device.local);
    if (!local) {
      throw new PierError('device_not_found', '无法解析本机设备标识。', 500);
    }
    cachedLocalDeviceId = local.id;
    return local.id;
  }

  async function findSessionById(sessionId: string): Promise<Session | undefined> {
    const catalog = await host.listSessions();
    const cached = catalog.sessions.find((item) => item.id === sessionId);
    if (cached) return cached;
    try {
      const detail = await host.readSession(sessionId, 1);
      return detail.session;
    } catch (error) {
      if (error instanceof PierError && error.status === 404) {
        return undefined;
      }
      throw error;
    }
  }

  async function resolveAuthorizedSessionTarget(
    req: FastifyRequest,
    rawSessionId: string,
    action: 'read' | 'reply',
  ): Promise<{ session: Session; cwd: string; deviceId: string }> {
    const sessionId = rawSessionId.trim();
    if (!sessionId) {
      throw new PierError('invalid_request', 'sessionId 不能为空。', 400);
    }

    const principal = host.getRequestPrincipal(req);
    if (!principal) {
      throw new PierError('git_access_denied', 'Git 能力仅限已认证用户访问。', 403);
    }

    // Always authorize BEFORE checking session existence to prevent existence oracles.
    const allowed = await host.authorizeSession(req, action, sessionId);
    if (!allowed) {
      throw new PierError(
        action === 'reply' ? 'git_write_denied' : 'git_access_denied',
        action === 'reply'
          ? '当前账号无权对该会话仓库执行暂存或提交操作。'
          : '当前账号无权查看该会话的 Git 信息。',
        403,
      );
    }

    const session = await findSessionById(sessionId);
    if (!session) {
      throw new PierError('session_not_found', `未找到会话：${sessionId}`, 404);
    }
    if (!session.cwd || !session.cwd.trim()) {
      throw new PierError('invalid_cwd', '目标会话未关联有效工作目录。', 400);
    }

    const deviceId = session.device?.id ?? (await resolveLocalDeviceId());
    return { session, cwd: session.cwd, deviceId };
  }

  host.registerRoutes(
    (rawApi) => {
      const api = rawApi as FastifyInstance;

      api.get<{ Querystring: { sessionId: string } }>(
        '/plugins/git/status',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              required: ['sessionId'],
              properties: {
                sessionId: sessionIdSchema,
              },
            },
          },
        },
        async (req, reply) => {
          const target = await resolveAuthorizedSessionTarget(req, req.query.sessionId, 'read');
          const [result, canWrite] = await Promise.all([
            host.callDevicePlugin<GitStatusResult>(
              target.deviceId,
              'git',
              'status',
              { cwd: target.cwd },
              { timeoutMs: rpcTimeoutMs },
            ),
            host.authorizeSession(req, 'reply', target.session.id),
          ]);
          setSecurityHeaders(reply);
          return { ...result, canWrite };
        },
      );

      api.get<{
        Querystring: {
          sessionId: string;
          file?: string;
          staged?: string;
          commit?: string;
          full?: string;
        };
      }>(
        '/plugins/git/diff',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              required: ['sessionId'],
              properties: {
                sessionId: sessionIdSchema,
                file: { type: 'string', maxLength: 2048 },
                staged: boolFlagSchema,
                commit: { type: 'string', minLength: 4, maxLength: 64 },
                full: boolFlagSchema,
              },
            },
          },
        },
        async (req, reply) => {
          const target = await resolveAuthorizedSessionTarget(req, req.query.sessionId, 'read');
          const result = await host.callDevicePlugin<GitDiffResult>(
            target.deviceId,
            'git',
            'diff',
            {
              cwd: target.cwd,
              ...(req.query.file !== undefined &&
                req.query.file !== '' && { file: req.query.file }),
              ...(parseBoolFlag(req.query.staged) && { staged: true }),
              ...(req.query.commit && { commit: req.query.commit }),
              ...(parseBoolFlag(req.query.full) && { full: true }),
              ...(configuredMaxDiffBytes !== undefined && { maxBytes: configuredMaxDiffBytes }),
            },
            { timeoutMs: rpcTimeoutMs },
          );
          setSecurityHeaders(reply);
          return result;
        },
      );

      api.get<{ Querystring: { sessionId: string; limit?: string } }>(
        '/plugins/git/log',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              required: ['sessionId'],
              properties: {
                sessionId: sessionIdSchema,
                limit: { type: 'string', pattern: '^[1-9][0-9]{0,2}$' },
              },
            },
          },
        },
        async (req, reply) => {
          let parsedLimit: number | undefined;
          if (req.query.limit !== undefined) {
            parsedLimit = Number.parseInt(req.query.limit, 10);
            if (
              !Number.isInteger(parsedLimit) ||
              parsedLimit < 1 ||
              parsedLimit > gitLimits.maxLogLimit
            ) {
              throw new PierError(
                'invalid_request',
                `limit 必须为 1 到 ${gitLimits.maxLogLimit} 之间的整数。`,
                400,
              );
            }
          }
          const target = await resolveAuthorizedSessionTarget(req, req.query.sessionId, 'read');
          const result = await host.callDevicePlugin<GitLogResult>(
            target.deviceId,
            'git',
            'log',
            {
              cwd: target.cwd,
              ...(parsedLimit !== undefined && { limit: parsedLimit }),
            },
            { timeoutMs: rpcTimeoutMs },
          );
          setSecurityHeaders(reply);
          return result;
        },
      );

      api.post<{ Body: GitStageRequestBody }>(
        '/plugins/git/stage',
        {
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['sessionId'],
              properties: {
                sessionId: sessionIdSchema,
                paths: {
                  type: 'array',
                  maxItems: gitLimits.maxPathsPerRequest,
                  items: { type: 'string', minLength: 1, maxLength: 2048 },
                },
                all: { type: 'boolean' },
              },
            },
          },
        },
        async (req, reply) => {
          const target = await resolveAuthorizedSessionTarget(req, req.body.sessionId, 'reply');
          const result = await host.callDevicePlugin<GitStageResult>(
            target.deviceId,
            'git',
            'stage',
            {
              cwd: target.cwd,
              ...(req.body.paths !== undefined && { paths: req.body.paths }),
              ...(req.body.all === true && { all: true }),
            },
            { timeoutMs: rpcTimeoutMs },
          );
          setSecurityHeaders(reply);
          return { ...result, status: { ...result.status, canWrite: true } };
        },
      );

      api.post<{ Body: GitStageRequestBody }>(
        '/plugins/git/unstage',
        {
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['sessionId'],
              properties: {
                sessionId: sessionIdSchema,
                paths: {
                  type: 'array',
                  maxItems: gitLimits.maxPathsPerRequest,
                  items: { type: 'string', minLength: 1, maxLength: 2048 },
                },
                all: { type: 'boolean' },
              },
            },
          },
        },
        async (req, reply) => {
          const target = await resolveAuthorizedSessionTarget(req, req.body.sessionId, 'reply');
          const result = await host.callDevicePlugin<GitStageResult>(
            target.deviceId,
            'git',
            'unstage',
            {
              cwd: target.cwd,
              ...(req.body.paths !== undefined && { paths: req.body.paths }),
              ...(req.body.all === true && { all: true }),
            },
            { timeoutMs: rpcTimeoutMs },
          );
          setSecurityHeaders(reply);
          return { ...result, status: { ...result.status, canWrite: true } };
        },
      );

      api.post<{ Body: GitCommitRequestBody }>(
        '/plugins/git/commit',
        {
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['sessionId', 'message'],
              properties: {
                sessionId: sessionIdSchema,
                message: {
                  type: 'string',
                  minLength: 1,
                  maxLength: gitLimits.maxCommitMessageChars,
                },
              },
            },
          },
        },
        async (req, reply) => {
          const target = await resolveAuthorizedSessionTarget(req, req.body.sessionId, 'reply');
          const result = await host.callDevicePlugin<GitCommitResult>(
            target.deviceId,
            'git',
            'commit',
            {
              cwd: target.cwd,
              message: req.body.message,
            },
            { timeoutMs: rpcTimeoutMs },
          );
          const principal = host.getRequestPrincipal(req);
          try {
            host.emitPluginEvent({
              type: 'committed',
              resourceId: result.commit.hash,
              sessionId: target.session.id,
              ...(principal?.role === 'user' && { ownerId: principal.id }),
              payload: {
                deviceId: target.deviceId,
                hash: result.commit.hash,
                shortHash: result.commit.shortHash,
                subject: result.commit.subject,
              },
            });
          } catch {
            /* Ignore plugin event emission errors during server shutdown. */
          }
          setSecurityHeaders(reply);
          return { ...result, status: { ...result.status, canWrite: true } };
        },
      );
    },
    { allowUserPrincipals: true },
  );
}
