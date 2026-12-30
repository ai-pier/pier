import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError, replyImageLimits, type PierMcpAccess } from '@ai-pier/core';
import type { PluginAgentToolDefinition, PluginAgentToolDescriptor } from '@ai-pier/core/plugin';
import { agentToolInputs, readTools } from './agent-tools.ts';
import type { agentToolCalls } from './plugin-observers.ts';
import type { PluginHostBindings } from './plugin-server-types.ts';

export interface RegisteredPluginTool {
  pluginId: string;
  descriptor: PluginAgentToolDescriptor;
  handler: PluginAgentToolDefinition['handler'];
  validate: (data: unknown) => boolean;
}

function parseToolAccess(access: unknown): PierMcpAccess {
  if (access === undefined) return 'read-write';
  if (access === 'read' || access === 'read-write') return access;
  throw new PierError('invalid_request', 'Invalid tool access', 400);
}

// Never pass unregistered names from the request path or body to observers.
function builtinIdentity(name: unknown) {
  if (typeof name !== 'string' || !Object.hasOwn(agentToolInputs, name)) return;
  const access: PierMcpAccess = readTools.has(name) ? 'read' : 'read-write';
  return { toolName: name, access };
}

export function registerPluginToolRoutes(opts: {
  api: FastifyInstance;
  token: string;
  bindings: PluginHostBindings;
  requireAdmin: (req: object) => void;
  core: (input: unknown, req: FastifyRequest) => Promise<object>;
  tools: ReadonlyMap<string, RegisteredPluginTool>;
  userEnabledPlugins: ReadonlySet<string>;
  calls: ReturnType<typeof agentToolCalls>;
}) {
  const { api, token, bindings, requireAdmin, core, tools, userEnabledPlugins, calls } = opts;

  api.get<{ Querystring: { access?: string } }>('/agent/tools', async (req) => {
    const principal = bindings.getRequestPrincipal(req);
    const caller = bindings.getTrustedCallerSession(req);
    if (!caller && (!principal || (principal.role !== 'admin' && userEnabledPlugins.size === 0)))
      requireAdmin(req);
    const requestedAccess = parseToolAccess(req.query.access);
    const access: PierMcpAccess = caller?.access === 'read' ? 'read' : requestedAccess;
    return [...tools.values()]
      .filter((t) =>
        caller
          ? t.pluginId === caller.restrictedPluginId
          : principal?.role === 'admin' || userEnabledPlugins.has(t.pluginId),
      )
      .map((t) => t.descriptor)
      .filter((t) => access === 'read-write' || t.access === 'read');
  });

  const bodyLimit = Math.ceil(replyImageLimits.totalBytes / 3) * 4 + 400_000;
  api.post('/agent-tools', { bodyLimit }, async (req) => {
    const body = req.body;
    const name = body && typeof body === 'object' && 'tool' in body ? body.tool : undefined;
    return calls.run(builtinIdentity(name), () => core(body, req));
  });

  api.post<{ Params: { toolName: string }; Querystring: { access?: string } }>(
    '/agent/tools/:toolName',
    { bodyLimit },
    async (req) => {
      const name = req.params.toolName;
      const plugin = tools.get(name);
      const caller = bindings.getTrustedCallerSession(req);
      const identity = plugin
        ? {
            toolName: name,
            access: plugin.descriptor.access,
            pluginId: plugin.pluginId,
            sessionId: caller?.sessionId,
          }
        : builtinIdentity(name);
      return calls.run(identity, async () => {
        const requestedAccess = parseToolAccess(req.query.access);
        const access: PierMcpAccess = caller?.access === 'read' ? 'read' : requestedAccess;
        if (caller && plugin?.pluginId !== caller.restrictedPluginId)
          throw new PierError('forbidden', '该工具不属于当前会话。', 403);
        if (!identity) throw new PierError('not_found', 'Tool not registered', 404);
        if (access === 'read' && identity.access !== 'read')
          throw new PierError('forbidden', 'Write access required', 403);
        if (!plugin) return core({ tool: name, args: req.body }, req);
        if (
          !caller &&
          (!userEnabledPlugins.has(plugin.pluginId) || !bindings.getRequestPrincipal(req))
        )
          requireAdmin(req);
        if (!plugin.validate(req.body))
          throw new PierError('invalid_request', 'Invalid tool arguments', 400);
        // Only the daemon workspace credential may attest a standard MCP
        // origin. Never promote a browser, service or plugin principal.
        const isTrustedMasterMcpCaller = (() => {
          if (caller || bindings.getRequestPrincipal(req)?.role !== 'admin') return false;
          const auth = Buffer.from(req.headers.authorization ?? '');
          const master = Buffer.from('Bearer ' + token);
          return auth.length === master.length && timingSafeEqual(auth, master);
        })();
        let callerSessionId: string | undefined;
        if (caller) {
          callerSessionId = caller.sessionId;
        } else if (isTrustedMasterMcpCaller) {
          const raw = req.headers['x-pier-mcp-session-id'];
          if (typeof raw === 'string') {
            const trimmed = raw.trim();
            if (trimmed.length > 0 && trimmed.length <= 200) {
              callerSessionId = trimmed;
            }
          }
        }
        try {
          return await plugin.handler(req.body as Record<string, unknown>, {
            access,
            ...(callerSessionId !== undefined && { callerSessionId }),
            async request({ method, url, payload }) {
              if (!url.startsWith('/api/') || (access === 'read' && method !== 'GET'))
                throw new PierError('forbidden', 'Invalid tool request', 403);
              const forwarded = bindings.forwardInternalAuth(req);
              if (isTrustedMasterMcpCaller) {
                if (callerSessionId !== undefined) {
                  forwarded.headers['x-pier-mcp-session-id'] = callerSessionId;
                }
                const requestId = req.headers['x-pier-mcp-request-id'];
                if (typeof requestId === 'string' && requestId.length <= 200) {
                  forwarded.headers['x-pier-mcp-request-id'] = requestId;
                }
              }
              try {
                const res = await api.inject({
                  method,
                  url,
                  payload,
                  headers: {
                    ...(!caller && { authorization: 'Bearer ' + token }),
                    ...forwarded.headers,
                  },
                });
                if (res.statusCode >= 400) {
                  const { error } = res.json();
                  throw new PierError(error.code, error.message, res.statusCode);
                }
                return res.json<object>();
              } finally {
                forwarded.cleanup?.();
              }
            },
          });
        } catch (e) {
          if (e instanceof Error && e.name === 'ZodError')
            throw new PierError('invalid_request', 'Invalid tool arguments', 400);
          throw e;
        }
      });
    },
  );
}
