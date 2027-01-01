import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { PierError } from '@ai-pier/core';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PluginPrincipal,
  type TrustedCallerSession,
} from '@ai-pier/core/plugin';
import {
  pluginServer,
  type PluginHostBindings,
  type PluginServerHost,
} from '../src/plugin-server.ts';

test('POST /agent/tools/:toolName passes ctx.callerSessionId only from trusted session credential or daemon master token', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-tool-caller-'));
  const masterToken = 'master-secret-token-12345';
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof PierError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    }
    return reply.status(500).send({ error: { code: 'internal_error', message: String(err) } });
  });

  let activePrincipal: PluginPrincipal | undefined;
  let activeTrustedCaller: TrustedCallerSession | undefined;
  const observedCallerSessionIds: Array<string | undefined> = [];

  const testPlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'caller-check',
    name: 'Caller Session Check',
    server(host) {
      host.registerRoutes(() => {}, { allowUserPrincipals: true });
      host.registerAgentTool({
        name: 'caller_check_echo',
        title: 'Echo Caller Session',
        description: 'Returns observed ctx.callerSessionId',
        access: 'read',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler(_args, ctx) {
          observedCallerSessionIds.push(ctx.callerSessionId);
          return { callerSessionId: ctx.callerSessionId ?? null };
        },
      });
    },
  };

  const host = {
    stateDir,
    options: {},
    log() {},
    notifyWorkspaceChange() {},
    emitPluginEvent() {},
    onEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    onSessionCreated: () => () => {},
    async listSessions() {
      return { sessions: [], issues: [] };
    },
    async listSessionsForRequest() {
      return { sessions: [], issues: [] };
    },
    async readSession() {
      throw new PierError('not_found', 'unused', 404);
    },
    async readSessionConfiguration() {
      throw new PierError('not_found', 'unused', 404);
    },
    async sendSystemMessage() {
      throw new PierError('not_found', 'unused', 404);
    },
    async createSession() {
      throw new PierError('not_found', 'unused', 404);
    },
    async readOperation() {
      return undefined;
    },
    listProviders: () => [],
    listRuntimeRoots: () => [],
  } as unknown as PluginServerHost;

  const bindings = {
    getRequestPrincipal: () => activePrincipal,
    getTrustedCallerSession: () => activeTrustedCaller,
    authorizeResource: async () => true,
    authorizeSession: async () => true,
    forwardInternalAuth: () => ({ headers: {} }),
    registerRoutes() {},
    registerAttentionProvider() {},
    listAttention: async () => [],
    registerSessionTopologyProvider() {},
    readSessionTopology: async () => new Map(),
    registerSessionTargetResolver() {},
    resolveSessionTarget: async () => undefined,
    registerSessionHealthProvider() {},
    readSessionHealth: async () => undefined,
    registerSessionSuccessionAdapter() {},
    listSuccessionCandidates: async () => [],
    executeSessionSuccession: async () => {
      throw new PierError('not_implemented', 'unused', 501);
    },
    inspectSessionSuccession: async () => ({ status: 'not_found' }),
    registerSessionSuccessionVerifier() {},
    verifySessionSuccession: async () => ({
      fromSessionId: '',
      toSessionId: '',
      verifiedAt: new Date().toISOString(),
      ok: true,
      checks: [],
    }),
    onPluginEvent: () => () => {},
    registerSessionCreationHook() {},
    registerDefaultPermissionModeResolver() {},
    registerMessageDecorationProvider() {},
    registerRoutingScopeAuthorizer() {},
    resolveRoute: async () => {
      throw new PierError('not_implemented', 'unused', 501);
    },
    assertDispatchRouteAllowed: async () => {},
    registerDeviceRpcHandler() {},
    callDeviceRpc: async () => ({}),
    openDeviceStream: async () => {
      throw new PierError('not_implemented', 'unused', 501);
    },
    listDeviceNodes: () => [],
    registerEventBridge() {},
    rollbackPlugin() {},
  } as unknown as PluginHostBindings;

  const ps = pluginServer([testPlugin], masterToken);
  await app.register(
    async (api) => {
      await ps.register(
        api,
        host,
        bindings,
        () => {
          if (activePrincipal?.role !== 'admin') {
            throw new PierError('forbidden', 'admin required', 403);
          }
        },
        async () => ({}),
      );
    },
    { prefix: '/api' },
  );
  await app.ready();
  assert.deepEqual(ps.failures(), []);

  t.after(async () => {
    await ps.close(app);
    await app.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  // 1. Restricted session credential: uses caller.sessionId and ignores any spoofed header
  activePrincipal = undefined;
  activeTrustedCaller = {
    sessionId: 'restricted-sess-1',
    restrictedPluginId: 'caller-check',
    access: 'read',
    requestId: 'req-restricted-1',
  };
  const restrictedRes = await app.inject({
    method: 'POST',
    url: '/api/agent/tools/caller_check_echo?access=read',
    headers: { 'x-pier-mcp-session-id': 'spoofed-header-session' },
    payload: {},
  });
  assert.equal(restrictedRes.statusCode, 200);
  assert.deepEqual(restrictedRes.json(), { callerSessionId: 'restricted-sess-1' });

  // 2. Trusted daemon master token + valid x-pier-mcp-session-id header: trimmed & propagated
  activeTrustedCaller = undefined;
  activePrincipal = { id: 'admin', role: 'admin' };
  const masterRes = await app.inject({
    method: 'POST',
    url: '/api/agent/tools/caller_check_echo?access=read',
    headers: {
      authorization: `Bearer ${masterToken}`,
      'x-pier-mcp-session-id': '  mcp-sess-42  ',
    },
    payload: {},
  });
  assert.equal(masterRes.statusCode, 200);
  assert.deepEqual(masterRes.json(), { callerSessionId: 'mcp-sess-42' });

  // 3. Trusted daemon master token with blank or >200-char header -> ignored (undefined)
  const blankHeaderRes = await app.inject({
    method: 'POST',
    url: '/api/agent/tools/caller_check_echo?access=read',
    headers: {
      authorization: `Bearer ${masterToken}`,
      'x-pier-mcp-session-id': '   ',
    },
    payload: {},
  });
  assert.equal(blankHeaderRes.statusCode, 200);
  assert.deepEqual(blankHeaderRes.json(), { callerSessionId: null });

  const overlongHeaderRes = await app.inject({
    method: 'POST',
    url: '/api/agent/tools/caller_check_echo?access=read',
    headers: {
      authorization: `Bearer ${masterToken}`,
      'x-pier-mcp-session-id': 's'.repeat(201),
    },
    payload: {},
  });
  assert.equal(overlongHeaderRes.statusCode, 200);
  assert.deepEqual(overlongHeaderRes.json(), { callerSessionId: null });

  // 4. Non-master-token admin (e.g., browser cookie / other token) spoofing x-pier-mcp-session-id -> ignored (undefined)
  const spoofedAdminRes = await app.inject({
    method: 'POST',
    url: '/api/agent/tools/caller_check_echo?access=read',
    headers: {
      authorization: 'Bearer wrong-non-master-token',
      'x-pier-mcp-session-id': 'forged-session-id',
    },
    payload: {},
  });
  assert.equal(spoofedAdminRes.statusCode, 200);
  assert.deepEqual(spoofedAdminRes.json(), { callerSessionId: null });

  // 5. Ordinary user principal spoofing x-pier-mcp-session-id -> ignored (undefined)
  activePrincipal = { id: 'user-1', role: 'user' };
  const spoofedUserRes = await app.inject({
    method: 'POST',
    url: '/api/agent/tools/caller_check_echo?access=read',
    headers: {
      authorization: `Bearer ${masterToken}`,
      'x-pier-mcp-session-id': 'forged-user-session',
    },
    payload: {},
  });
  assert.equal(spoofedUserRes.statusCode, 200);
  assert.deepEqual(spoofedUserRes.json(), { callerSessionId: null });

  assert.deepEqual(observedCallerSessionIds, [
    'restricted-sess-1',
    'mcp-sess-42',
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});
