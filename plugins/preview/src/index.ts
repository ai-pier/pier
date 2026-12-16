import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PluginResourceAction,
  type PluginResourceDescriptor,
} from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import { PreviewEngine, type PreviewEngineOptions } from './engine.ts';
import type { CreatePreviewSessionInput, PreviewInteractInput } from './model.ts';
import { collectSelfPorts, type PreviewSecurityPolicy } from './security.ts';
import { discoverLocalTargets } from './targets.ts';
import { previewTools } from './tools.ts';

export * from './model.ts';
export * from './security.ts';
export * from './targets.ts';
export * from './engine.ts';
export * from './client.ts';
export * from './tools.ts';

export interface PreviewPluginOptions extends PreviewEngineOptions {
  /** Additional local ports blocked from preview (merged with Pier's own listening ports). */
  blockedPorts?: readonly number[];
  /** Optional explicitly-confirmed privileged loopback ports (< 1024) permitted for preview. */
  allowedPorts?: readonly number[];
}

const sessionIdParamSchema = {
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 128 },
  },
};

function readNumberList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is number => typeof item === 'number' && Number.isInteger(item));
}

export function createPreviewPlugin(options: PreviewPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'preview',
    name: 'Local Browser & Dev Server Preview',
    description:
      'Safely preview loopback dev servers inside PierSidePane via headless Chromium remote viewport or isolated read-only sandbox fallback.',
    version: manifest.version,
    cli: registerCli,
    skill: () => readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8'),
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    server(host) {
      for (const tool of previewTools) host.registerAgentTool(tool);

      const executablePath =
        options.executablePath ??
        (typeof host.options.executablePath === 'string' ? host.options.executablePath : undefined);
      const disableHeadless =
        options.disableHeadless ??
        (typeof host.options.disableHeadless === 'boolean'
          ? host.options.disableHeadless
          : undefined);
      const maxSessions =
        options.maxSessions ??
        (typeof host.options.maxSessions === 'number' ? host.options.maxSessions : undefined);

      const optionBlockedPorts = [
        ...(options.blockedPorts ?? []),
        ...readNumberList(host.options.blockedPorts),
      ];
      const optionAllowedPorts = [
        ...(options.allowedPorts ?? []),
        ...readNumberList(host.options.allowedPorts),
      ];

      const engine = new PreviewEngine({
        executablePath,
        disableHeadless,
        maxSessions,
        log: (level, msg, fields) => host.log(level, msg, fields),
      });

      async function assertAuthorized(
        req: FastifyRequest,
        action: PluginResourceAction,
        resource: PluginResourceDescriptor,
      ): Promise<void> {
        const principal = host.getRequestPrincipal(req);
        if (!principal) {
          throw new PierError('preview_access_denied', '预览能力仅限已认证用户访问。', 403);
        }
        const ok = await host.authorizeResource(req, action, resource);
        if (!ok) {
          throw new PierError('preview_access_denied', '无权访问或操作本地预览资源。', 403);
        }
      }

      function securityPolicyFor(api: FastifyInstance, req: FastifyRequest): PreviewSecurityPolicy {
        const blockedPorts = collectSelfPorts({
          serverAddress: api.server?.address?.(),
          socketLocalPort: req.socket?.localPort,
          hostHeader: typeof req.headers.host === 'string' ? req.headers.host : undefined,
          envPort: process.env.PIER_PORT,
          extraBlockedPorts: optionBlockedPorts,
        });
        return {
          blockedPorts,
          allowedPorts: optionAllowedPorts,
        };
      }

      host.registerRoutes(
        (rawApi) => {
          const api = rawApi as FastifyInstance;

          api.get('/plugins/preview/targets', async (req, reply) => {
            await assertAuthorized(req, 'read', { type: 'preview-targets', id: 'local' });
            const policy = securityPolicyFor(api, req);
            const excludedPorts = new Set<number>(policy.blockedPorts ?? []);
            const [availability, targets] = await Promise.all([
              engine.checkHeadlessAvailability(),
              discoverLocalTargets({ excludedPorts }),
            ]);
            const sessions = [];
            for (const entry of engine.listSessions()) {
              const canRead = await host.authorizeResource(req, 'read', {
                type: 'preview-session',
                id: entry.summary.id,
                ...(entry.ownerId !== undefined && { ownerId: entry.ownerId }),
              });
              if (canRead) sessions.push(entry.summary);
            }
            reply.header('Cache-Control', 'no-store');
            reply.header('X-Content-Type-Options', 'nosniff');
            return {
              mode: availability.available ? 'headless' : 'sandbox',
              headlessAvailable: availability.available,
              ...(availability.reason ? { headlessReason: availability.reason } : {}),
              excludedPorts: [...excludedPorts].sort((a, b) => a - b),
              targets,
              sessions,
            };
          });

          api.get('/plugins/preview/sessions', async (req, reply) => {
            await assertAuthorized(req, 'read', { type: 'preview-targets', id: 'local' });
            const visible = [];
            for (const entry of engine.listSessions()) {
              const ok = await host.authorizeResource(req, 'read', {
                type: 'preview-session',
                id: entry.summary.id,
                ...(entry.ownerId !== undefined && { ownerId: entry.ownerId }),
              });
              if (ok) visible.push(entry.summary);
            }
            reply.header('Cache-Control', 'no-store');
            return { sessions: visible };
          });

          api.post<{ Body: CreatePreviewSessionInput }>(
            '/plugins/preview/sessions',
            {
              schema: {
                body: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    url: { type: 'string', maxLength: 2048 },
                    host: { type: 'string', maxLength: 256 },
                    port: { type: 'number' },
                    path: { type: 'string', maxLength: 1024 },
                    viewport: { type: 'string', enum: ['desktop', 'mobile'] },
                    mode: { type: 'string', enum: ['auto', 'headless', 'sandbox'] },
                  },
                },
              },
            },
            async (req, reply) => {
              await assertAuthorized(req, 'write', { type: 'preview-targets', id: 'local' });
              const principal = host.getRequestPrincipal(req);
              const policy = securityPolicyFor(api, req);
              const session = await engine.createSession(req.body ?? {}, policy, principal?.id);
              reply.header('Cache-Control', 'no-store');
              reply.header('X-Content-Type-Options', 'nosniff');
              return session;
            },
          );

          api.get<{ Params: { id: string } }>(
            '/plugins/preview/sessions/:id',
            { schema: { params: sessionIdParamSchema } },
            async (req, reply) => {
              const meta = engine.getSessionMeta(req.params.id);
              if (!meta) {
                throw new PierError(
                  'preview_session_not_found',
                  `未找到预览会话：${req.params.id}`,
                  404,
                );
              }
              await assertAuthorized(req, 'read', {
                type: 'preview-session',
                id: meta.summary.id,
                ...(meta.ownerId !== undefined && { ownerId: meta.ownerId }),
              });
              reply.header('Cache-Control', 'no-store');
              return meta.summary;
            },
          );

          api.get<{
            Params: { id: string };
            Querystring: { format?: 'json' | 'png' | 'jpeg'; imageType?: 'jpeg' | 'png' };
          }>(
            '/plugins/preview/sessions/:id/frame',
            {
              schema: {
                params: sessionIdParamSchema,
                querystring: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    format: { type: 'string', enum: ['json', 'png', 'jpeg'] },
                    imageType: { type: 'string', enum: ['jpeg', 'png'] },
                  },
                },
              },
            },
            async (req, reply) => {
              const meta = engine.getSessionMeta(req.params.id);
              if (!meta) {
                throw new PierError(
                  'preview_session_not_found',
                  `未找到预览会话：${req.params.id}`,
                  404,
                );
              }
              await assertAuthorized(req, 'read', {
                type: 'preview-session',
                id: meta.summary.id,
                ...(meta.ownerId !== undefined && { ownerId: meta.ownerId }),
              });
              const wantsBinary = req.query.format === 'png' || req.query.format === 'jpeg';
              const imageType = wantsBinary
                ? (req.query.format as 'png' | 'jpeg')
                : req.query.imageType === 'png'
                  ? 'png'
                  : 'jpeg';
              const { frame, buffer } = await engine.captureFrame(req.params.id, { imageType });
              reply.header('Cache-Control', 'no-store');
              reply.header('X-Content-Type-Options', 'nosniff');
              if (wantsBinary && buffer && frame.mimeType) {
                reply.header('X-Preview-Url', encodeURIComponent(frame.url));
                reply.header('X-Preview-Title', encodeURIComponent(frame.title));
                reply.header('X-Preview-Console-Errors', String(frame.consoleErrorCount));
                return reply.type(frame.mimeType).send(buffer);
              }
              return frame;
            },
          );

          api.get<{ Params: { id: string }; Querystring: { intervalMs?: number } }>(
            '/plugins/preview/sessions/:id/stream',
            {
              schema: {
                params: sessionIdParamSchema,
                querystring: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    intervalMs: { type: 'integer', minimum: 400, maximum: 10000 },
                  },
                },
              },
            },
            async (req, reply) => {
              const meta = engine.getSessionMeta(req.params.id);
              if (!meta) {
                throw new PierError(
                  'preview_session_not_found',
                  `未找到预览会话：${req.params.id}`,
                  404,
                );
              }
              await assertAuthorized(req, 'read', {
                type: 'preview-session',
                id: meta.summary.id,
                ...(meta.ownerId !== undefined && { ownerId: meta.ownerId }),
              });
              reply.hijack();
              reply.raw.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-store',
                Connection: 'keep-alive',
                'X-Content-Type-Options': 'nosniff',
              });
              const intervalMs = req.query.intervalMs ?? 1200;
              let closed = false;
              let inFlight = false;
              const push = async () => {
                if (closed || inFlight) return;
                inFlight = true;
                try {
                  const { frame } = await engine.captureFrame(req.params.id);
                  if (!closed) {
                    reply.raw.write(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`);
                  }
                } catch {
                  if (!closed) {
                    closed = true;
                    reply.raw.end();
                  }
                } finally {
                  inFlight = false;
                }
              };
              const timer = setInterval(() => void push(), intervalMs);
              timer.unref();
              req.raw.on('close', () => {
                closed = true;
                clearInterval(timer);
              });
              void push();
            },
          );

          api.post<{ Params: { id: string }; Body: PreviewInteractInput }>(
            '/plugins/preview/sessions/:id/interact',
            {
              schema: {
                params: sessionIdParamSchema,
                body: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['type'],
                  properties: {
                    type: {
                      type: 'string',
                      enum: [
                        'click',
                        'move',
                        'wheel',
                        'type',
                        'key',
                        'navigate',
                        'back',
                        'forward',
                        'reload',
                        'viewport',
                        'clear-console',
                      ],
                    },
                    x: { type: 'number' },
                    y: { type: 'number' },
                    button: { type: 'string', enum: ['left', 'right', 'middle'] },
                    clickCount: { type: 'integer', minimum: 1, maximum: 2 },
                    deltaX: { type: 'number' },
                    deltaY: { type: 'number' },
                    text: { type: 'string', maxLength: 2000 },
                    key: { type: 'string', maxLength: 64 },
                    url: { type: 'string', maxLength: 2048 },
                    host: { type: 'string', maxLength: 256 },
                    port: { type: 'number' },
                    path: { type: 'string', maxLength: 1024 },
                    viewport: { type: 'string', enum: ['desktop', 'mobile'] },
                  },
                },
              },
            },
            async (req, reply) => {
              const meta = engine.getSessionMeta(req.params.id);
              if (!meta) {
                throw new PierError(
                  'preview_session_not_found',
                  `未找到预览会话：${req.params.id}`,
                  404,
                );
              }
              await assertAuthorized(req, 'write', {
                type: 'preview-session',
                id: meta.summary.id,
                ...(meta.ownerId !== undefined && { ownerId: meta.ownerId }),
              });
              const policy = securityPolicyFor(api, req);
              const frame = await engine.interact(req.params.id, req.body, policy);
              reply.header('Cache-Control', 'no-store');
              reply.header('X-Content-Type-Options', 'nosniff');
              return frame;
            },
          );

          api.post<{ Params: { id: string }; Body: { fullPage?: boolean } | undefined }>(
            '/plugins/preview/sessions/:id/snapshot',
            {
              schema: {
                params: sessionIdParamSchema,
                body: {
                  anyOf: [
                    { type: 'null' },
                    {
                      type: 'object',
                      additionalProperties: false,
                      properties: { fullPage: { type: 'boolean' } },
                    },
                  ],
                },
              },
            },
            async (req, reply) => {
              const meta = engine.getSessionMeta(req.params.id);
              if (!meta) {
                throw new PierError(
                  'preview_session_not_found',
                  `未找到预览会话：${req.params.id}`,
                  404,
                );
              }
              await assertAuthorized(req, 'read', {
                type: 'preview-session',
                id: meta.summary.id,
                ...(meta.ownerId !== undefined && { ownerId: meta.ownerId }),
              });
              const snapshot = await engine.captureSnapshot(req.params.id, {
                fullPage: req.body?.fullPage === true,
              });
              reply.header('Cache-Control', 'no-store');
              reply.header('X-Content-Type-Options', 'nosniff');
              return snapshot;
            },
          );

          api.delete<{ Params: { id: string } }>(
            '/plugins/preview/sessions/:id',
            { schema: { params: sessionIdParamSchema } },
            async (req, reply) => {
              const meta = engine.getSessionMeta(req.params.id);
              if (!meta) {
                throw new PierError(
                  'preview_session_not_found',
                  `未找到预览会话：${req.params.id}`,
                  404,
                );
              }
              await assertAuthorized(req, 'write', {
                type: 'preview-session',
                id: meta.summary.id,
                ...(meta.ownerId !== undefined && { ownerId: meta.ownerId }),
              });
              await engine.closeSession(req.params.id);
              reply.header('Cache-Control', 'no-store');
              return {
                deleted: true,
                sessionId: req.params.id,
                activeSessions: engine.activeSessionCount,
              };
            },
          );
        },
        { allowUserPrincipals: true },
      );

      return {
        async close() {
          await engine.close();
        },
      };
    },
  };
}

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const webRoot = new URL(manifest.pierWeb, import.meta.url);
export const previewPlugin = createPreviewPlugin();
export default previewPlugin;
