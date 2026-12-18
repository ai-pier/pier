import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';
import { chromium } from 'playwright';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type PendingQuestion,
  type PierEvent,
  type SessionList,
} from '../packages/core/src/index.ts';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginServerHost,
  type PluginEventBatch,
  type PluginSubject,
  type PluginWorkspaceInfo,
} from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createPierHub, createPierNode, remoteSession } from '../packages/hub/src/index.ts';
import { connection } from '../apps/daemon/src/device-wire.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import {
  addRuntimeEntries,
  builtinRuntimeAliases,
  builtinRuntimePresets,
  listRuntimeEntries,
  loadRuntimes,
  removeRuntimeEntry,
} from '../apps/daemon/src/runtimes.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';

const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const Fastify = daemonRequire('fastify') as (opts?: Record<string, unknown>) => {
  register(fn: (app: unknown) => Promise<void> | void, opts?: Record<string, unknown>): void;
  setErrorHandler(
    fn: (
      error: unknown,
      req: { id: string },
      reply: { status(code: number): { send(body: unknown): void } },
    ) => void,
  ): void;
  ready(): Promise<void>;
  close(): Promise<void>;
  inject(opts: {
    method: string;
    url: string;
    payload?: unknown;
  }): Promise<{ statusCode: number; json(): unknown }>;
};
const { WebSocket } = daemonRequire('ws') as {
  WebSocket: new (
    url: string,
    opts?: { headers?: Record<string, string> },
  ) => import('node:events').EventEmitter & { close(): void };
};

interface TestPluginApi {
  get(path: string, handler: (req: { query?: Record<string, unknown> }) => unknown): void;
  post(path: string, handler: (req: { body?: Record<string, unknown> }) => unknown): void;
}

function fakeAdapter(
  agent: string,
  cwd: string,
  opts: {
    sessions?: NativeSession[];
    onSend?: (nativeId: string, text: string) => Promise<void> | void;
    pendingQuestions?: PendingQuestion[];
  } = {},
): Adapter {
  const sessions = new Map<string, NativeSession>(
    (
      opts.sessions ?? [
        {
          nativeId: 'ses_1',
          title: 'Demo Session',
          cwd,
          updatedAt: '2026-04-01T00:00:00.000Z',
          activity: { state: 'idle' },
        },
      ]
    ).map((s) => [s.nativeId, s]),
  );
  const messagesBySession = new Map<
    string,
    Array<{ id: string; role: 'user' | 'assistant'; text: string }>
  >();
  return {
    agent,
    supportsPierMcp: true,
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      const found = sessions.get(id);
      if (!found) throw new Error('missing ' + id);
      return found;
    },
    async read(id) {
      const session = sessions.get(id);
      if (!session) throw new Error('missing ' + id);
      return {
        session,
        access: { mode: 'reply' },
        messages: messagesBySession.get(id) ?? [],
        ...(opts.pendingQuestions && { pendingQuestions: opts.pendingQuestions }),
      };
    },
    async send(id, text) {
      if (!sessions.has(id)) throw new Error('missing ' + id);
      await opts.onSend?.(id, text);
      const list = messagesBySession.get(id) ?? [];
      list.push({ id: `m-${list.length + 1}`, role: 'user', text });
      messagesBySession.set(id, list);
      return { nativeId: id };
    },
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(25);
  }
  throw new Error('Timed out waiting for condition');
}

test('RuntimeExtension identify enables isolated multi-instance registration and per-instance stateDir', async (t) => {
  assert.equal(builtinRuntimeAliases.acp, '@ai-pier/runtime-acp');
  const root = await mkdtemp(join(tmpdir(), 'pier-rt-multi-'));
  const stateDir = join(root, 'state');
  const modFile = join(root, 'generic-acp.mjs');
  t.after(() => rm(root, { recursive: true, force: true }));

  await writeFile(
    modFile,
    `export default {
  protocolVersion: 1,
  id: 'acp',
  label: 'Generic ACP',
  identify(options) {
    const preset = String(options.preset || 'custom');
    return {
      id: 'acp-' + preset,
      label: 'ACP ' + preset.toUpperCase(),
    };
  },
  create({ options, stateDir, sessionMcp, providers }) {
    const preset = String(options.preset || 'custom');
    const id = 'acp-' + preset;
    const mcp = sessionMcp(preset);
    const prov = providers ? providers(preset) : undefined;
    return {
      source: preset,
      adapter: {
        agent: id,
        async list() {
          return [{
            nativeId: 'ses_' + preset,
            title: id + '@' + stateDir,
            cwd: stateDir,
            updatedAt: '2026-04-01T00:00:00.000Z',
          }];
        },
        async lookup(nativeId) {
          return {
            nativeId,
            title: id + '@' + stateDir,
            cwd: stateDir,
            updatedAt: '2026-04-01T00:00:00.000Z',
          };
        },
        async read(nativeId) {
          return {
            session: {
              nativeId,
              title: id + '@' + stateDir,
              cwd: stateDir,
              updatedAt: '2026-04-01T00:00:00.000Z',
            },
            access: { mode: 'reply' },
            messages: [],
          };
        },
        async send(nativeId) {
          return { nativeId };
        },
        pierMcpAccess(nativeId) {
          return mcp.access(nativeId);
        },
        sessionProvider(nativeId) {
          return prov?.assigned(nativeId);
        },
      },
    };
  },
};\n`,
  );

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PIER_RUNTIME_CONFIG;

  const first = await addRuntimeEntries(stateDir, [modFile], {
    options: { preset: 'gemini' },
    env,
  });
  assert.equal(first.added[0].id, 'acp-gemini');
  assert.equal(first.added[0].label, 'ACP GEMINI');
  assert.equal(first.added[0].updated, false);

  const second = await addRuntimeEntries(stateDir, [modFile], {
    options: { preset: 'opencode' },
    env,
  });
  assert.equal(second.added[0].id, 'acp-opencode');
  assert.equal(second.added[0].label, 'ACP OPENCODE');
  assert.equal(second.added[0].updated, false);

  // Re-adding acp-gemini updates only acp-gemini in place
  const updated = await addRuntimeEntries(stateDir, [modFile], {
    options: { preset: 'gemini', extra: '1' },
    env,
  });
  assert.equal(updated.added[0].id, 'acp-gemini');
  assert.equal(updated.added[0].updated, true);

  const listed = await listRuntimeEntries(stateDir, env);
  assert.deepEqual(
    listed.entries.map((e) => ({ id: e.id, label: e.label })),
    [
      { id: 'acp-gemini', label: 'ACP GEMINI' },
      { id: 'acp-opencode', label: 'ACP OPENCODE' },
    ],
  );

  const mcpNamespaces: string[] = [];
  const providerNamespaces: string[] = [];
  const bindings = await loadRuntimes(
    stateDir,
    env,
    (identity) => {
      mcpNamespaces.push(identity);
      return {
        access: () => undefined,
        remember: () => {},
        servers: () => ({}),
      };
    },
    (identity) => {
      providerNamespaces.push(identity);
      return {
        list: () => [],
        resolve: async () => {
          throw new Error('unused');
        },
        assigned: () => undefined,
        remember: () => {},
      };
    },
  );
  assert.deepEqual(mcpNamespaces, ['acp-gemini:gemini', 'acp-opencode:opencode']);
  assert.deepEqual(providerNamespaces, ['acp-gemini:gemini', 'acp-opencode:opencode']);

  const service = new PierService(bindings, () => true);
  const catalog = await service.list();
  assert.equal(catalog.sessions.length, 2);
  const geminiSession = catalog.sessions.find((s) => s.agent === 'acp-gemini')!;
  const opencodeSession = catalog.sessions.find((s) => s.agent === 'acp-opencode')!;
  assert.equal(geminiSession.agentLabel, 'ACP GEMINI');
  assert.equal(opencodeSession.agentLabel, 'ACP OPENCODE');
  assert.equal(geminiSession.cwd, join(stateDir, 'runtimes', 'acp-gemini'));
  assert.equal(opencodeSession.cwd, join(stateDir, 'runtimes', 'acp-opencode'));
  assert.equal((await stat(geminiSession.cwd)).isDirectory(), true);
  assert.equal((await stat(opencodeSession.cwd)).isDirectory(), true);

  // Removing one effective ID leaves sibling instance intact
  const removed = await removeRuntimeEntry(stateDir, 'acp-gemini', env);
  assert.equal(removed.remaining, 1);
  const afterRemove = await listRuntimeEntries(stateDir, env);
  assert.deepEqual(
    afterRemove.entries.map((e) => e.id),
    ['acp-opencode'],
  );
});

test('preset runtime shorthands (gemini / opencode) inject ACP presets, preserve options on re-add, and remove safely', async (t) => {
  assert.equal(builtinRuntimeAliases.gemini, '@ai-pier/runtime-acp');
  assert.equal(builtinRuntimeAliases.opencode, '@ai-pier/runtime-acp');
  assert.deepEqual(builtinRuntimePresets.gemini.defaultOptions, { preset: 'gemini' });
  assert.deepEqual(builtinRuntimePresets.opencode.defaultOptions, { preset: 'opencode' });

  const root = await mkdtemp(join(tmpdir(), 'pier-rt-preset-'));
  const stateDir = join(root, 'state');
  const pkgDir = join(stateDir, 'runtime-packages', 'node_modules', '@ai-pier', 'runtime-acp');
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(pkgDir, { recursive: true });
  await writeFile(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: '@ai-pier/runtime-acp', type: 'module', exports: './index.js' }),
  );
  await writeFile(
    join(pkgDir, 'index.js'),
    `export default {
  protocolVersion: 1,
  id: 'acp',
  label: 'Generic ACP',
  identify(options) {
    const preset = typeof options.preset === 'string' ? options.preset : '';
    const customId = typeof options.id === 'string' ? options.id : '';
    if (!preset && !customId) {
      throw new Error('ACP requires preset or id+command');
    }
    const id = customId || ('acp-' + preset);
    const defaultLabel = preset === 'gemini' ? 'Gemini CLI' : preset === 'opencode' ? 'OpenCode' : id;
    const label = typeof options.label === 'string' && options.label.trim() ? options.label : defaultLabel;
    return { id, label };
  },
  create() {
    throw new Error('unused');
  },
};\n`,
  );

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PIER_RUNTIME_CONFIG;

  // Registering both presets in a single command resolves distinct ACP entries
  const first = await addRuntimeEntries(stateDir, ['gemini', 'opencode'], { env });
  assert.deepEqual(
    first.added.map((item) => ({ id: item.id, label: item.label, updated: item.updated })),
    [
      { id: 'acp-gemini', label: 'Gemini CLI', updated: false },
      { id: 'acp-opencode', label: 'OpenCode', updated: false },
    ],
  );

  // Updating gemini with custom profile/label merges preset defaults automatically
  const customized = await addRuntimeEntries(stateDir, ['gemini'], {
    options: { profile: '/work/gemini', label: 'Work Gemini' },
    env,
  });
  assert.equal(customized.added[0].id, 'acp-gemini');
  assert.equal(customized.added[0].label, 'Work Gemini');
  assert.equal(customized.added[0].updated, true);

  // Re-adding gemini without --options (e.g. upgrade flow) preserves existing options and label
  const refreshed = await addRuntimeEntries(stateDir, ['gemini'], { env });
  assert.equal(refreshed.added[0].id, 'acp-gemini');
  assert.equal(refreshed.added[0].label, 'Work Gemini');
  assert.equal(refreshed.added[0].updated, true);

  // Adding a second Gemini instance with an explicit id stays separate
  const secondGemini = await addRuntimeEntries(stateDir, ['gemini'], {
    options: { id: 'gemini-work', profile: '/work/gemini-2' },
    env,
  });
  assert.equal(secondGemini.added[0].id, 'gemini-work');
  assert.equal(secondGemini.added[0].label, 'Gemini CLI');
  assert.equal(secondGemini.added[0].updated, false);

  // Conflicting preset option is rejected clearly
  await assert.rejects(
    () =>
      addRuntimeEntries(stateDir, ['gemini'], {
        options: { preset: 'opencode' },
        env,
      }),
    (err: unknown) => err instanceof PierError && err.code === 'invalid_request',
  );

  const listed = await listRuntimeEntries(stateDir, env);
  assert.deepEqual(
    listed.entries.map((e) => ({ id: e.id, options: e.options })),
    [
      {
        id: 'acp-gemini',
        options: { preset: 'gemini', profile: '/work/gemini', label: 'Work Gemini' },
      },
      { id: 'acp-opencode', options: { preset: 'opencode' } },
      {
        id: 'gemini-work',
        options: { preset: 'gemini', id: 'gemini-work', profile: '/work/gemini-2' },
      },
    ],
  );

  // Removing `gemini` removes only default `acp-gemini`, never sibling ACP instances
  const removedGemini = await removeRuntimeEntry(stateDir, 'gemini', env);
  assert.equal(removedGemini.remaining, 2);
  assert.deepEqual(
    (await listRuntimeEntries(stateDir, env)).entries.map((e) => e.id),
    ['acp-opencode', 'gemini-work'],
  );

  // Removing `gemini` again returns 404 instead of falling back to package-wide removal
  await assert.rejects(
    () => removeRuntimeEntry(stateDir, 'gemini', env),
    (err: unknown) => err instanceof PierError && err.code === 'runtime_not_found',
  );

  // Removing `opencode` removes only `acp-opencode`, leaving custom `gemini-work` intact
  const removedOpencode = await removeRuntimeEntry(stateDir, 'opencode', env);
  assert.equal(removedOpencode.remaining, 1);
  assert.deepEqual(
    (await listRuntimeEntries(stateDir, env)).entries.map((e) => e.id),
    ['gemini-work'],
  );
});

test('host.workspace and host.onWorkspaceChange reflect runtime hub/node transitions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-ws-role-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const seen: PluginWorkspaceInfo[] = [];
  let hostRef!: PierPluginServerHost;
  const plugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'ws-probe',
    name: 'Workspace Probe',
    server(host) {
      hostRef = host;
      const off = host.onWorkspaceChange((ws) => seen.push(ws));
      return { close: off };
    },
  };
  const hub = await createPierHub({ stateDir: dir, plugins: [plugin] });
  t.after(() => hub.close());
  await hub.app.ready();

  assert.deepEqual(hostRef.workspace(), { id: hub.hubId, role: 'hub' });
  const remoteHubId = randomUUID();
  await hub.hub.store.join({
    id: remoteHubId,
    origin: 'http://127.0.0.1:9999',
    token: 'tok_1234567890',
  });
  assert.deepEqual(hostRef.workspace(), { id: hub.hubId, role: 'node', hubId: remoteHubId });
  await hub.hub.store.leave();
  assert.deepEqual(hostRef.workspace(), { id: hub.hubId, role: 'hub' });
  assert.deepEqual(seen, [
    { id: hub.hubId, role: 'node', hubId: remoteHubId },
    { id: hub.hubId, role: 'hub' },
  ]);
});

test('host.captureSubject and host.requestAs enforce allowlist, multi-tenant ACL, and human vs automation semantics', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-request-as-'));
  const hubDir = join(root, 'hub');
  const aliceDir = join(root, 'alice');
  const bobDir = join(root, 'bob');
  const cwd = join(root, 'work');
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const humanSends: string[] = [];
  const sendFlags: boolean[] = [];
  const captured: Record<string, PluginSubject | undefined> = {};
  let hostRef!: PierPluginServerHost;

  const probePlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'auth-probe',
    name: 'Auth Probe',
    server(host) {
      hostRef = host;
      const off = host.onHumanSend((id) => humanSends.push(id));
      host.registerSendPromptContributor(({ text, isHumanSend }) => {
        sendFlags.push(isHumanSend);
        return { text };
      });
      host.registerRoutes(
        (rawApi) => {
          const api = rawApi as TestPluginApi;
          api.get('/auth-probe/capture', async (req) => {
            const key = String(req.query?.key ?? 'default');
            captured[key] = host.captureSubject(req);
            return { captured: captured[key] ?? null };
          });
        },
        {
          allowUserPrincipals: true,
          authenticateRequest(req) {
            const headers = (req as { headers?: Record<string, unknown> }).headers;
            return headers?.['x-webhook-secret'] === 'hook-ok';
          },
        },
      );
      return { close: off };
    },
  };

  const hub = await createPierHub({
    stateDir: hubDir,
    plugins: [probePlugin],
    policy: {
      resolvePrincipal(req) {
        const user = req.headers['x-test-user'];
        if (user === 'alice' || user === 'bob') {
          return { id: user, role: 'user', metadata: { tenant: 't1' } };
        }
        return undefined;
      },
    },
  });
  t.after(() => hub.close());
  const origin = await hub.listen();

  const aliceNode = createPierNode({
    stateDir: aliceDir,
    name: 'Alice Box',
    bindings: [{ adapter: fakeAdapter('codex', cwd), source: 'alice-src' }],
  });
  const bobNode = createPierNode({
    stateDir: bobDir,
    name: 'Bob Box',
    bindings: [{ adapter: fakeAdapter('codex', cwd), source: 'bob-src' }],
  });
  t.after(async () => {
    await aliceNode.close();
    await bobNode.close();
  });

  const aliceCode = (await hub.issuePairCode({ ownerId: 'alice', origin })).code;
  const bobCode = (await hub.issuePairCode({ ownerId: 'bob', origin })).code;
  await aliceNode.pairWithCode({ origin, code: aliceCode });
  await bobNode.pairWithCode({ origin, code: bobCode });
  await waitFor(() => hub.hub.online(aliceNode.deviceId) && hub.hub.online(bobNode.deviceId));
  await waitFor(async () => {
    const [a, b] = await Promise.all([
      hub.hub.store.get(aliceNode.deviceId),
      hub.hub.store.get(bobNode.deviceId),
    ]);
    return (a?.sessions.length ?? 0) > 0 && (b?.sessions.length ?? 0) > 0;
  });

  const aliceLocalId = (await hub.hub.store.get(aliceNode.deviceId))!.sessions[0].id;
  const bobLocalId = (await hub.hub.store.get(bobNode.deviceId))!.sessions[0].id;
  const aliceSessionId = remoteSession(aliceNode.deviceId, aliceLocalId);
  const bobSessionId = remoteSession(bobNode.deviceId, bobLocalId);

  // 1. captureSubject captures authenticated workspace users & admin
  const rAlice = await hub.app.inject({
    method: 'GET',
    url: '/api/auth-probe/capture?key=alice',
    headers: { 'x-test-user': 'alice' },
  });
  assert.equal(rAlice.statusCode, 200);
  assert.deepEqual(captured.alice, { id: 'alice', role: 'user', metadata: { tenant: 't1' } });

  const rAdmin = await hub.app.inject({
    method: 'GET',
    url: '/api/auth-probe/capture?key=admin',
    headers: { authorization: 'Bearer ' + hub.masterToken },
  });
  assert.equal(rAdmin.statusCode, 200);
  assert.deepEqual(captured.admin, { id: 'admin', role: 'admin' });

  // 2. Webhook-authenticated guest MUST NOT capture a workspace subject
  const rHook = await hub.app.inject({
    method: 'GET',
    url: '/api/auth-probe/capture?key=webhook',
    headers: { 'x-webhook-secret': 'hook-ok' },
  });
  assert.equal(rHook.statusCode, 200);
  assert.equal(captured.webhook, undefined);

  // 3. Share guest cannot reach plugin route and cannot capture a subject
  const grant = await hub.issueSessionGrant(aliceSessionId, { mode: 'reply' });
  const rShare = await hub.app.inject({
    method: 'GET',
    url: '/api/auth-probe/capture?key=share',
    headers: { authorization: 'Bearer ' + grant.token },
  });
  assert.equal(rShare.statusCode, 403);
  assert.equal(captured.share, undefined);

  // 4. requestAs allowlist rejects disallowed endpoints & path traversal
  const aliceSub = captured.alice!;
  await assert.rejects(
    () =>
      hostRef.requestAs(aliceSub, {
        origin: 'automation',
        method: 'GET',
        url: '/api/devices',
      }),
    (err: { status?: number; code?: string }) => err.status === 403 && err.code === 'forbidden',
  );
  await assert.rejects(
    () =>
      hostRef.requestAs(aliceSub, {
        origin: 'automation',
        method: 'GET',
        url: '/api/sessions/..%2Fdevices',
      }),
    (err: { status?: number; code?: string }) => err.status === 403 && err.code === 'forbidden',
  );
  // Static sibling route /api/sessions/search must NOT match dynamic /api/sessions/:id
  await assert.rejects(
    () =>
      hostRef.requestAs(aliceSub, {
        origin: 'automation',
        method: 'GET',
        url: '/api/sessions/search?query=demo',
      }),
    (err: { status?: number; code?: string }) => err.status === 403 && err.code === 'forbidden',
  );

  // 5. requestAs enforces multi-tenant ACL (Alice sees only Alice's device & cannot touch Bob's session)
  const aliceDevices = await hostRef.requestAs<{ devices: Array<{ id: string }> }>(aliceSub, {
    origin: 'automation',
    method: 'GET',
    url: '/api/workspace/devices',
  });
  assert.deepEqual(
    aliceDevices.devices.map((d) => d.id),
    [aliceNode.deviceId],
  );
  const aliceSessions = await hostRef.requestAs<SessionList>(aliceSub, {
    origin: 'human',
    method: 'GET',
    url: '/api/sessions',
  });
  assert.deepEqual(
    aliceSessions.sessions.map((session) => session.id),
    [aliceSessionId],
  );

  await assert.rejects(
    () =>
      hostRef.requestAs(aliceSub, {
        origin: 'automation',
        method: 'GET',
        url: '/api/sessions/' + encodeURIComponent(bobSessionId),
      }),
    (err: { status?: number; code?: string }) =>
      err.status === 403 && err.code === 'session_access_denied',
  );

  // 6. origin: 'automation' sends as user WITHOUT triggering onHumanSend; origin: 'human' DOES trigger onHumanSend
  await hostRef.requestAs(aliceSub, {
    origin: 'automation',
    method: 'POST',
    url: '/api/sessions/' + encodeURIComponent(aliceSessionId) + '/messages',
    payload: { text: 'automated follow-up', requestId: randomUUID() },
  });
  assert.deepEqual(humanSends, []);

  await hostRef.requestAs(aliceSub, {
    origin: 'human',
    method: 'POST',
    url: '/api/sessions/' + encodeURIComponent(aliceSessionId) + '/messages',
    payload: { text: 'feishu human reply', requestId: randomUUID() },
  });
  assert.deepEqual(humanSends, [aliceSessionId]);
  assert.deepEqual(sendFlags, [false, true]);

  // A plugin origin cannot grant peer privileges, or turn a peer message into a human send.
  const peer = {
    origin: 'human',
    method: 'POST',
    url: '/api/sessions/' + encodeURIComponent(aliceSessionId) + '/messages',
    payload: { text: 'peer update', requestId: randomUUID(), fromSessionId: bobSessionId },
  } as const;
  await assert.rejects(hostRef.requestAs(aliceSub, peer), { status: 403 });
  await hostRef.requestAs(captured.admin!, peer);
  assert.deepEqual(humanSends, [aliceSessionId]);
  assert.deepEqual(sendFlags, [false, true, false]);

  // External callers cannot suppress human hooks by forging the internal origin.
  const external = await hub.app.inject({
    method: 'POST',
    url: peer.url,
    headers: {
      authorization: 'Bearer ' + hub.masterToken,
      'x-pier-internal-origin': 'automation',
    },
    payload: { text: 'direct reply', requestId: randomUUID() },
  });
  assert.equal(external.statusCode, 200);
  assert.deepEqual(humanSends, [aliceSessionId, aliceSessionId]);
  assert.deepEqual(sendFlags, [false, true, false, true]);
});

test('host.watchEvents replays native and plugin.* events with reset semantics, and EventStore emits session.capabilities on first pendingQuestions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-watch-events-'));
  const cwd = join(dir, 'work');
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Direct EventStore verification: first detail with pendingQuestions emits session.capabilities
  const storeDir = join(dir, 'store-only');
  await mkdir(storeDir, { recursive: true });
  const eventStore = new EventStore(storeDir);
  t.after(() => eventStore.close());
  const seenStoreEvents: PierEvent[] = [];
  eventStore.subscribe(({ event }) => seenStoreEvents.push(event));
  const ses = {
    id: 'codex.src.ses_q1',
    nativeId: 'ses_q1',
    agent: 'codex',
    title: 'Question Session',
    cwd,
    updatedAt: '2026-04-01T00:00:00.000Z',
    activity: { state: 'running' as const },
  };
  eventStore.catalog({ sessions: [ses], issues: [] }, () => true, ['codex']);
  eventStore.detail({
    session: ses,
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [],
    pendingQuestions: [
      {
        key: 'q-1',
        turnId: 'turn-1',
        blocking: true,
        skip: 'decline',
        questions: [
          {
            id: 'q1',
            title: 'Pick one?',
            allowCustom: false,
            options: [{ label: 'A', value: 'a', description: 'Option A' }],
          },
        ],
      },
    ],
  });
  assert.ok(seenStoreEvents.some((e) => e.type === 'session.capabilities'));

  // 2. Hub watchEvents verification (native + plugin.* + cursor replay + epoch reset + onEvent untouched)
  const onEventReceived: PierEvent[] = [];
  let hostRef!: PierPluginServerHost;
  const plugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'watcher-demo',
    name: 'Watcher Demo',
    server(host) {
      hostRef = host;
      const off = host.onEvent((event) => onEventReceived.push(event));
      return { close: off };
    },
  };
  const hub = await createPierHub({
    stateDir: join(dir, 'hub'),
    plugins: [plugin],
    bindings: [
      {
        adapter: fakeAdapter('codex', cwd, {
          sessions: [
            {
              nativeId: 'ses_live_q',
              title: 'Live Question Session',
              cwd,
              updatedAt: '2026-04-01T00:00:00.000Z',
              activity: { state: 'running' },
            },
          ],
          pendingQuestions: [
            {
              key: 'q-live',
              turnId: 'turn-live',
              blocking: false,
              skip: 'local',
              questions: [
                {
                  id: 'q1',
                  title: 'Continue?',
                  allowCustom: false,
                  options: [{ label: 'Yes', value: 'yes', description: 'Go' }],
                },
              ],
            },
          ],
        }),
        source: 'watch-src',
      },
    ],
  });
  t.after(() => hub.close());
  await hub.app.ready();

  // Wait for initial catalog & capabilities observation
  const resetBatches: PluginEventBatch[] = [];
  const offReset = hostRef.watchEvents(
    { types: ['plugin.watcher-demo.ping'], after: { epoch: 'stale-epoch-id', cursor: 10 } },
    (batch) => {
      resetBatches.push(batch);
    },
  );
  t.after(offReset);
  await waitFor(() => resetBatches.length >= 1);
  assert.equal(resetBatches[0].reset, true);
  assert.deepEqual(resetBatches[0].events, []);
  const liveEpoch = resetBatches[0].epoch;

  hostRef.emitPluginEvent({ type: 'ping', payload: { n: 1 } });
  await waitFor(() => resetBatches.some((b) => !b.reset && b.events.length === 1));
  const pingEvent = resetBatches.find((b) => !b.reset)!.events[0];
  assert.equal(pingEvent.type, 'plugin.watcher-demo.ping');

  // Subscribe and append in the same turn while the initial bounds are still resolving.
  const live: PierEvent[] = [];
  const stopLive = hostRef.watchEvents({ types: ['plugin.watcher-demo.*'] }, (batch) => {
    live.push(...batch.events);
  });
  hostRef.emitPluginEvent({ type: 'pong', payload: { n: 2 } });
  await waitFor(() => live.length > 0);
  stopLive();
  assert.deepEqual(
    live.map((event) => event.type),
    ['plugin.watcher-demo.pong'],
  );
  assert.ok(live[0].cursor > pingEvent.cursor);

  // Replay from cursor 0 catches BOTH native session.capabilities AND plugin.watcher-demo.ping
  const replayed: PierEvent[] = [];
  const offReplay = hostRef.watchEvents(
    {
      types: ['session.capabilities', 'plugin.watcher-demo.ping'],
      after: { epoch: liveEpoch, cursor: 0 },
    },
    (batch) => {
      replayed.push(...batch.events);
    },
  );
  t.after(offReplay);
  await waitFor(
    () =>
      replayed.some((e) => e.type === 'session.capabilities') &&
      replayed.some((e) => e.type === 'plugin.watcher-demo.ping'),
  );

  // Legacy onEvent still ignores plugin.* events
  assert.ok(!onEventReceived.some((e) => e.source === 'plugin'));
});

test('plugin.node exposes listRuntimeRoots on local Hub and remote createPierNode via callDevicePlugin', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-plugin-call-'));
  const hubDir = join(root, 'hub');
  const aliceDir = join(root, 'alice');
  const cwd = join(root, 'work');
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const makeSyncPlugin = (): PierPlugin => ({
    protocolVersion: pluginProtocolVersion,
    id: 'sync-probe',
    name: 'Sync Probe',
    server(host) {
      host.registerRoutes(
        (rawApi) => {
          const api = rawApi as TestPluginApi;
          api.post('/sync-probe/call', async (req) => {
            const body = req.body as { deviceId: string; method: string; input?: unknown };
            return host.callDevicePlugin(body.deviceId, 'sync-probe', body.method, body.input, {
              request: req,
            });
          });
        },
        { allowUserPrincipals: true },
      );
    },
    node(host) {
      host.registerMethod('echo', (input) => ({
        deviceId: host.deviceId,
        roots: host.listRuntimeRoots?.() ?? [],
        input,
      }));
    },
  });

  const hub = await createPierHub({
    stateDir: hubDir,
    bindings: [{ adapter: fakeAdapter('codex', cwd), source: 'hub-src' }],
    plugins: [makeSyncPlugin()],
    policy: {
      resolvePrincipal(req) {
        const user = req.headers['x-test-user'];
        if (user === 'alice' || user === 'bob') return { id: user, role: 'user' };
        return undefined;
      },
    },
  });
  t.after(() => hub.close());
  const origin = await hub.listen();

  // 1. Local device call exposes listRuntimeRoots()
  const localOk = await hub.app.inject({
    method: 'POST',
    url: '/api/sync-probe/call',
    headers: { authorization: 'Bearer ' + hub.masterToken },
    payload: { deviceId: hub.hubId, method: 'echo', input: { k: 'local' } },
  });
  assert.equal(localOk.statusCode, 200);
  const localBody = localOk.json() as {
    deviceId: string;
    roots: Array<{ agent: string; sourcePrefix: string; rootDir: string }>;
    input: { k: string };
  };
  assert.equal(localBody.deviceId, hub.hubId);
  assert.deepEqual(localBody.input, { k: 'local' });
  assert.equal(localBody.roots.length, 1);
  assert.equal(localBody.roots[0].agent, 'codex');
  assert.equal(localBody.roots[0].rootDir, 'hub-src');

  // 2. Remote createPierNode exposes listRuntimeRoots() and enforces tenant ACL
  const aliceNode = createPierNode({
    stateDir: aliceDir,
    name: 'Alice Node',
    bindings: [{ adapter: fakeAdapter('claude', cwd), source: 'alice-claude-src' }],
    plugins: [makeSyncPlugin()],
  });
  t.after(() => aliceNode.close());
  const pairCode = (await hub.issuePairCode({ ownerId: 'alice', origin })).code;
  await aliceNode.pairWithCode({ origin, code: pairCode });
  await waitFor(() => hub.hub.online(aliceNode.deviceId));

  const remoteOk = await hub.app.inject({
    method: 'POST',
    url: '/api/sync-probe/call',
    headers: { 'x-test-user': 'alice' },
    payload: { deviceId: aliceNode.deviceId, method: 'echo', input: { k: 'remote' } },
  });
  assert.equal(remoteOk.statusCode, 200);
  const remoteBody = remoteOk.json() as {
    deviceId: string;
    roots: Array<{ agent: string; sourcePrefix: string; rootDir: string }>;
    input: { k: string };
  };
  assert.equal(remoteBody.deviceId, aliceNode.deviceId);
  assert.deepEqual(remoteBody.input, { k: 'remote' });
  assert.equal(remoteBody.roots[0].agent, 'claude');
  assert.equal(remoteBody.roots[0].rootDir, 'alice-claude-src');

  const bobDenied = await hub.app.inject({
    method: 'POST',
    url: '/api/sync-probe/call',
    headers: { 'x-test-user': 'bob' },
    payload: { deviceId: aliceNode.deviceId, method: 'echo' },
  });
  assert.equal(bobDenied.statusCode, 403);
  assert.equal(bobDenied.json().error.code, 'device_access_denied');
});

test('Matters POST /api/matters/delegations/:id/resolve enforces revision, concurrency, DB option text, ACL, and avoids paused-by-human', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-matters-resolve-api-'));
  const cwd = join(root, 'work');
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const sentMessages: Array<{ nativeId: string; text: string }> = [];
  let releaseFirstSend: (() => void) | undefined;
  let firstSendStarted = false;

  const adapter = fakeAdapter('codex', cwd, {
    sessions: [
      {
        nativeId: 'sup_1',
        title: 'Coordinator',
        cwd,
        updatedAt: '2026-04-01T00:00:00.000Z',
        activity: { state: 'idle' },
      },
      {
        nativeId: 'child_1',
        title: 'Worker Child',
        cwd,
        updatedAt: '2026-04-01T00:00:00.000Z',
        activity: { state: 'idle' },
      },
    ],
    async onSend(nativeId, text) {
      sentMessages.push({ nativeId, text });
      if (!firstSendStarted) {
        firstSendStarted = true;
        await new Promise<void>((r) => {
          releaseFirstSend = r;
        });
      }
    },
  });

  const escalatedEvents: PierEvent[] = [];
  const hub = await createPierHub({
    stateDir: join(root, 'hub'),
    bindings: [{ adapter, source: 'resolve-src' }],
    plugins: [createMattersPlugin({ coalesceMs: 50 })],
    onEvent(event) {
      if (event.type === 'plugin.matters.delegation.escalated') {
        escalatedEvents.push(event);
      }
    },
    policy: {
      resolvePrincipal(req) {
        const user = req.headers['x-test-user'];
        if (user === 'alice' || user === 'bob') return { id: user, role: 'user' };
        return undefined;
      },
    },
  });
  t.after(() => hub.close());
  await hub.app.ready();

  const listRes = await hub.app.inject({
    method: 'GET',
    url: '/api/sessions',
    headers: { authorization: 'Bearer ' + hub.masterToken },
  });
  const sessions = listRes.json().sessions as Array<{ id: string; nativeId: string }>;
  const supId = sessions.find((s) => s.nativeId === 'sup_1')!.id;
  const childId = sessions.find((s) => s.nativeId === 'child_1')!.id;

  const matter = (
    await hub.app.inject({
      method: 'POST',
      url: '/api/matters',
      headers: { authorization: 'Bearer ' + hub.masterToken },
      payload: { title: 'Resolve Matter', ownerId: 'alice' },
    })
  ).json() as { id: string };

  const delegation = (
    await hub.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: { authorization: 'Bearer ' + hub.masterToken },
      payload: {
        matterId: matter.id,
        supervisorSessionId: supId,
        childSessionId: childId,
        goal: 'Implement resolve',
      },
    })
  ).json() as { id: string; escalationRevision: number };
  assert.equal(delegation.escalationRevision, 0);

  const escalated = (
    await hub.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${delegation.id}/escalate`,
      headers: { authorization: 'Bearer ' + hub.masterToken },
      payload: {
        reason: 'Pick deployment target',
        options: ['Deploy to staging', 'Hold release'],
        toHuman: true,
      },
    })
  ).json() as { id: string; status: string; escalationRevision: number };
  assert.equal(escalated.status, 'needs-human');
  assert.equal(escalated.escalationRevision, 1);
  await waitFor(() => escalatedEvents.length >= 1);
  assert.equal(
    (escalatedEvents[0].payload as { escalationRevision?: number })?.escalationRevision,
    1,
  );

  // Matter guest token cannot call /resolve
  const matterGrant = (
    await hub.app.inject({
      method: 'POST',
      url: `/api/matters/${matter.id}/grants`,
      headers: { authorization: 'Bearer ' + hub.masterToken },
      payload: { mode: 'collaborate' },
    })
  ).json() as { token: string };
  const guestRes = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${delegation.id}/resolve`,
    headers: { authorization: 'Bearer ' + matterGrant.token },
    payload: {
      requestId: randomUUID(),
      escalationRevision: 1,
      optionIndex: 0,
      target: 'child',
    },
  });
  assert.equal(guestRes.statusCode, 403);

  // Bob (no matter write access) gets 403
  const bobRes = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${delegation.id}/resolve`,
    headers: { 'x-test-user': 'bob' },
    payload: {
      requestId: randomUUID(),
      escalationRevision: 1,
      optionIndex: 0,
      target: 'child',
    },
  });
  assert.equal(bobRes.statusCode, 403);

  // Alice owns the matter, but does NOT own the local hub child session -> session_access_denied (403) and claim released!
  const aliceNoSession = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${delegation.id}/resolve`,
    headers: { 'x-test-user': 'alice' },
    payload: {
      requestId: randomUUID(),
      escalationRevision: 1,
      optionIndex: 0,
      target: 'child',
    },
  });
  assert.equal(aliceNoSession.statusCode, 403);
  assert.equal(aliceNoSession.json().error.code, 'session_access_denied');

  // Stale revision rejected with 409
  const staleRes = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${delegation.id}/resolve`,
    headers: { authorization: 'Bearer ' + hub.masterToken },
    payload: {
      requestId: randomUUID(),
      escalationRevision: 99,
      optionIndex: 0,
      target: 'child',
    },
  });
  assert.equal(staleRes.statusCode, 409);
  assert.equal(staleRes.json().error.code, 'escalation_revision_mismatch');

  // Concurrent resolve race: only ONE succeeds, second gets 409, adapter receives exactly ONE message
  const reqA = randomUUID();
  const reqB = randomUUID();
  const p1 = hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${delegation.id}/resolve`,
    headers: { authorization: 'Bearer ' + hub.masterToken },
    payload: {
      requestId: reqA,
      escalationRevision: 1,
      optionIndex: 0,
      target: 'child',
    },
  });
  await waitFor(() => firstSendStarted);
  const p2 = hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${delegation.id}/resolve`,
    headers: { authorization: 'Bearer ' + hub.masterToken },
    payload: {
      requestId: reqB,
      escalationRevision: 1,
      optionIndex: 1,
      target: 'child',
    },
  });
  const res2 = await p2;
  assert.equal(res2.statusCode, 409);
  assert.equal(res2.json().error.code, 'escalation_resolve_in_progress');
  releaseFirstSend?.();
  const res1 = await p1;
  assert.equal(res1.statusCode, 200);
  const resolvedBody = res1.json() as {
    delegation: { status: string; autoRounds: number; escalation?: { resolution?: string } };
  };
  // Status restored to active (NOT paused-by-human!)
  assert.equal(resolvedBody.delegation.status, 'active');
  assert.equal(resolvedBody.delegation.autoRounds, 0);
  assert.equal(resolvedBody.delegation.escalation?.resolution, 'Deploy to staging');
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].nativeId, 'child_1');
  assert.ok(sentMessages[0].text.startsWith('人工拍板决定：Deploy to staging'));
});

test('Matters /resolve guards: no unauthorized child title leak, post-delivery hook failure settled once, and failed turnStatus preserved', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-matters-resolve-guards-'));
  const cwd = join(root, 'work');
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const sentMessages: Array<{ nativeId: string; text: string }> = [];
  let failNextDeliveryHook = false;
  let returnFailedTurnStatus = false;

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [
        {
          nativeId: 'sup_alice',
          title: 'Alice Supervisor',
          cwd,
          updatedAt: '2026-04-01T00:00:00.000Z',
          activity: { state: 'idle' },
        },
        {
          nativeId: 'child_secret',
          title: 'TOP_SECRET_BOB_TITLE',
          cwd,
          updatedAt: '2026-04-01T00:00:00.000Z',
          activity: { state: 'idle' },
        },
      ];
    },
    async lookup(id) {
      const all = await this.list(() => {});
      const found = all.find((s) => s.nativeId === id);
      if (!found) throw new Error('missing ' + id);
      return found;
    },
    async read(id) {
      const session = await this.lookup(id);
      return { session, access: { mode: 'reply' }, messages: [] };
    },
    async send(id, text) {
      sentMessages.push({ nativeId: id, text });
      return returnFailedTurnStatus
        ? { nativeId: id, turnId: 'turn-fail-1', turnStatus: 'failed' }
        : { nativeId: id };
    },
  };

  const hookFlakyPlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'flaky-hook',
    name: 'Flaky Hook',
    server(host) {
      host.registerSendPromptContributor(({ text }) => ({
        text,
        onDelivered: failNextDeliveryHook
          ? () => {
              failNextDeliveryHook = false;
              throw new Error('post-delivery hook exploded');
            }
          : undefined,
      }));
    },
  };

  let supPublicId = '';
  let childPublicId = '';
  const hub = await createPierHub({
    stateDir: join(root, 'hub'),
    bindings: [{ adapter, source: 'guard-src' }],
    plugins: [createMattersPlugin({ coalesceMs: 50 }), hookFlakyPlugin],
    policy: {
      resolvePrincipal(req) {
        if (req.headers['x-test-user'] === 'alice') return { id: 'alice', role: 'user' };
        return undefined;
      },
      authorizeSession(principal, _action, ctx) {
        // Alice can access sup_alice, NOT child_secret
        return principal.id === 'alice' && ctx.sessionId === supPublicId;
      },
    },
  });
  t.after(() => hub.close());
  await hub.app.ready();

  const sessions = (
    await hub.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { authorization: 'Bearer ' + hub.masterToken },
    })
  ).json().sessions as Array<{ id: string; nativeId: string }>;
  supPublicId = sessions.find((s) => s.nativeId === 'sup_alice')!.id;
  childPublicId = sessions.find((s) => s.nativeId === 'child_secret')!.id;

  const matter = (
    await hub.app.inject({
      method: 'POST',
      url: '/api/matters',
      headers: { authorization: 'Bearer ' + hub.masterToken },
      payload: { title: 'Alice Matter', ownerId: 'alice' },
    })
  ).json() as { id: string };

  const del = (
    await hub.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: { authorization: 'Bearer ' + hub.masterToken },
      payload: {
        matterId: matter.id,
        supervisorSessionId: supPublicId,
        childSessionId: childPublicId,
        goal: 'Guard check',
      },
    })
  ).json() as { id: string };

  // 1. Target supervisor when caller lacks read access to child: must NOT leak TOP_SECRET_BOB_TITLE
  const esc1 = (
    await hub.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${del.id}/escalate`,
      headers: { authorization: 'Bearer ' + hub.masterToken },
      payload: { reason: 'Need input', options: ['Approve A', 'Reject B'], toHuman: true },
    })
  ).json() as { escalationRevision: number };

  const resSup = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${del.id}/resolve`,
    headers: { 'x-test-user': 'alice' },
    payload: {
      requestId: randomUUID(),
      escalationRevision: esc1.escalationRevision,
      optionIndex: 0,
      target: 'supervisor',
    },
  });
  assert.equal(resSup.statusCode, 200);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].nativeId, 'sup_alice');
  assert.ok(!sentMessages[0].text.includes('TOP_SECRET_BOB_TITLE'));
  assert.ok(sentMessages[0].text.includes('Approve A'));

  // 2. Post-delivery hook failure (plugin_delivery_hook_failed) settles resolution without duplicate resend
  const esc2 = (
    await hub.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${del.id}/escalate`,
      headers: { authorization: 'Bearer ' + hub.masterToken },
      payload: { reason: 'Hook test', options: ['Ship now'], toHuman: true },
    })
  ).json() as { escalationRevision: number };
  failNextDeliveryHook = true;
  const resHook = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${del.id}/resolve`,
    headers: { authorization: 'Bearer ' + hub.masterToken },
    payload: {
      requestId: randomUUID(),
      escalationRevision: esc2.escalationRevision,
      optionIndex: 0,
      target: 'child',
    },
  });
  assert.equal(resHook.statusCode, 200);
  assert.equal(resHook.json().delegation.status, 'active');
  // Second click with new requestId is rejected (no duplicate native send)
  const resDup = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${del.id}/resolve`,
    headers: { authorization: 'Bearer ' + hub.masterToken },
    payload: {
      requestId: randomUUID(),
      escalationRevision: esc2.escalationRevision,
      optionIndex: 0,
      target: 'child',
    },
  });
  assert.equal(resDup.statusCode, 409);
  assert.equal(sentMessages.length, 2);

  // 3. Synchronous failed turnStatus preserves failure & transitions to reviewing (not active/running)
  const esc3 = (
    await hub.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${del.id}/escalate`,
      headers: { authorization: 'Bearer ' + hub.masterToken },
      payload: { reason: 'Fail turn test', options: ['Retry step'], toHuman: true },
    })
  ).json() as { escalationRevision: number };
  returnFailedTurnStatus = true;
  const resFail = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${del.id}/resolve`,
    headers: { authorization: 'Bearer ' + hub.masterToken },
    payload: {
      requestId: randomUUID(),
      escalationRevision: esc3.escalationRevision,
      optionIndex: 0,
      target: 'child',
    },
  });
  assert.equal(resFail.statusCode, 200);
  const failedDel = resFail.json().delegation as { status: string; lastChildActivity?: string };
  assert.equal(failedDel.status, 'reviewing');
  assert.equal(failedDel.lastChildActivity, 'failed');
});

test('Matters /resolve accepts custom text on option-less legacy needs-human rows, validates XOR/length, replays idempotently, and reconciles delivery_unknown with customText', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-matters-custom-api-'));
  const cwd = join(root, 'work');
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const now = new Date().toISOString();
  const sentMessages: Array<{ nativeId: string; text: string }> = [];
  let failNextSendWithUnknown = false;
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [
        {
          nativeId: 'sup_c',
          title: 'Custom Supervisor',
          cwd,
          updatedAt: now,
          activity: { state: 'idle' },
        },
        {
          nativeId: 'child_c',
          title: 'Custom Child',
          cwd,
          updatedAt: now,
          activity: { state: 'idle' },
        },
      ];
    },
    async lookup(id) {
      const nativeId = id;
      if (nativeId === 'sup_c' || nativeId === 'child_c') {
        return {
          nativeId,
          title: nativeId === 'sup_c' ? 'Custom Supervisor' : 'Custom Child',
          cwd,
          updatedAt: now,
          activity: { state: 'idle' },
        };
      }
      throw new Error('missing ' + id);
    },
    async read(id) {
      return { session: await this.lookup(id), access: { mode: 'reply' }, messages: [] };
    },
    async send(id, text) {
      if (failNextSendWithUnknown) {
        failNextSendWithUnknown = false;
        throw new PierError('delivery_unknown', 'connection lost before receipt', 502);
      }
      sentMessages.push({ nativeId: id, text });
      return { nativeId: id, deliveredAt: now, turnId: 'turn-custom-' + sentMessages.length };
    },
  };

  const hubStateDir = join(root, 'hub');
  const hub = await createPierHub({
    stateDir: hubStateDir,
    bindings: [{ adapter, source: 'custom-src' }],
    plugins: [createMattersPlugin({ coalesceMs: 50 })],
  });
  t.after(() => hub.close());
  await hub.app.ready();
  const auth = { authorization: 'Bearer ' + hub.masterToken };

  const sessions = (
    await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: auth })
  ).json().sessions as Array<{ id: string; nativeId: string }>;
  const supId = sessions.find((s) => s.nativeId === 'sup_c')!.id;
  const childId = sessions.find((s) => s.nativeId === 'child_c')!.id;

  const matter = (
    await hub.app.inject({
      method: 'POST',
      url: '/api/matters',
      headers: auth,
      payload: { title: 'Custom Decision Matter' },
    })
  ).json() as { id: string };

  const createBareDelegation = async (goal: string) => {
    const createdRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: auth,
      payload: { matterId: matter.id, supervisorSessionId: supId, childSessionId: childId, goal },
    });
    assert.equal(createdRes.statusCode, 200, createdRes.body);
    const created = createdRes.json() as { id: string };
    // Direct status transition without an escalation payload: the legacy/option-less producer path at revision 0.
    const patched = await hub.app.inject({
      method: 'PATCH',
      url: `/api/matters/delegations/${created.id}`,
      headers: auth,
      payload: { status: 'needs-human', lastSummary: 'auto rounds exhausted, no options recorded' },
    });
    assert.equal(patched.statusCode, 200);
    return patched.json() as {
      id: string;
      status: string;
      escalationRevision: number;
      escalation?: unknown;
    };
  };

  const bare = await createBareDelegation('Bare legacy stop');
  // The public PATCH transition stamps revision 1 for a fresh needs-human entry even with no
  // escalation payload; raw legacy rev-0 rows are covered by the store/contract suites.
  assert.equal(bare.status, 'needs-human');
  assert.equal(bare.escalationRevision, 1);
  assert.equal(bare.escalation, undefined);
  const bareRev = bare.escalationRevision;

  const resolveUrl = `/api/matters/delegations/${bare.id}/resolve`;
  const postResolve = (payload: Record<string, unknown>) =>
    hub.app.inject({ method: 'POST', url: resolveUrl, headers: auth, payload });

  // Validation: exactly one of optionIndex/customText, non-blank, length-capped.
  const neither = await postResolve({
    requestId: randomUUID(),
    escalationRevision: bareRev,
    target: 'child',
  });
  assert.equal(neither.statusCode, 400);
  const both = await postResolve({
    requestId: randomUUID(),
    escalationRevision: bareRev,
    target: 'child',
    optionIndex: 0,
    customText: 'both',
  });
  assert.equal(both.statusCode, 400);
  const blank = await postResolve({
    requestId: randomUUID(),
    escalationRevision: bareRev,
    target: 'child',
    customText: '   ',
  });
  assert.equal(blank.statusCode, 400);
  const tooLong = await postResolve({
    requestId: randomUUID(),
    escalationRevision: bareRev,
    target: 'child',
    customText: 'x'.repeat(1001),
  });
  assert.equal(tooLong.statusCode, 400);
  const badOption = await postResolve({
    requestId: randomUUID(),
    escalationRevision: bareRev,
    target: 'child',
    optionIndex: 0,
  });
  assert.equal(badOption.statusCode, 400);

  // Happy path: custom text decides the option-less row and resumes the child.
  const customText = '按这个方向继续：先补测试，再合入。';
  const reqOk = randomUUID();
  const okRes = await postResolve({
    requestId: reqOk,
    escalationRevision: bareRev,
    target: 'child',
    customText,
  });
  assert.equal(okRes.statusCode, 200, okRes.body);
  const okBody = okRes.json() as {
    delegation: {
      status: string;
      escalation?: { resolution?: string; resolvedOptionIndex?: number };
    };
  };
  assert.equal(okBody.delegation.status, 'active');
  assert.equal(okBody.delegation.escalation?.resolution, customText);
  assert.equal(okBody.delegation.escalation?.resolvedOptionIndex, undefined);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].nativeId, 'child_c');
  assert.ok(
    sentMessages[0].text.startsWith(`人工拍板决定：${customText}`),
    `decision message must carry the custom text as its prefix, got: ${sentMessages[0].text}`,
  );

  // Idempotent replay with the same requestId is a duplicate and must not resend.
  const replayRes = await postResolve({
    requestId: reqOk,
    escalationRevision: bareRev,
    target: 'child',
    customText,
  });
  assert.equal(replayRes.statusCode, 200);
  assert.equal((replayRes.json() as { duplicate?: boolean }).duplicate, true);
  assert.equal(sentMessages.length, 1);

  // delivery_unknown: the pending claim must carry the full custom text for retry-without-resend.
  const unknownDel = await createBareDelegation('Custom unknown delivery');
  const unknownRev = unknownDel.escalationRevision;
  failNextSendWithUnknown = true;
  const reqUnknown = randomUUID();
  const unknownText = '网络恢复后按原意见执行，不要改写。';
  const unknownRes = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${unknownDel.id}/resolve`,
    headers: auth,
    payload: {
      requestId: reqUnknown,
      escalationRevision: unknownRev,
      target: 'child',
      customText: unknownText,
    },
  });
  assert.equal(unknownRes.statusCode, 409);
  const unknownBody = unknownRes.json() as {
    error: { code: string };
    pendingClaim: { requestId: string; customText?: string; optionIndex?: number };
  };
  assert.equal(unknownBody.error.code, 'delivery_unknown');
  assert.equal(unknownBody.pendingClaim.requestId, reqUnknown);
  assert.equal(unknownBody.pendingClaim.customText, unknownText);
  assert.equal(unknownBody.pendingClaim.optionIndex, undefined);

  const ws = (
    await hub.app.inject({ method: 'GET', url: '/api/matters/workspace', headers: auth })
  ).json() as {
    delegations: Array<{ id: string; pendingEscalationClaim?: { customText?: string } }>;
  };
  assert.deepEqual(ws.delegations.find((d) => d.id === unknownDel.id)?.pendingEscalationClaim, {
    requestId: reqUnknown,
    escalationRevision: unknownRev,
    target: 'child',
    customText: unknownText,
  });

  const journalDb = new DatabaseSync(join(hubStateDir, 'pier.sqlite'));
  t.after(() => journalDb.close());
  journalDb
    .prepare("UPDATE sends SET state='completed', result=? WHERE id=?")
    .run(
      JSON.stringify({ nativeId: 'child_c', deliveredAt: now, turnId: 'turn-confirmed' }),
      reqUnknown,
    );

  const reconciled = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${unknownDel.id}/resolve`,
    headers: auth,
    payload: {
      requestId: reqUnknown,
      escalationRevision: unknownRev,
      target: 'child',
      customText: unknownText,
    },
  });
  assert.equal(reconciled.statusCode, 200);
  const reconciledBody = reconciled.json() as {
    duplicate?: boolean;
    delegation: { status: string };
  };
  assert.equal(reconciledBody.duplicate, true);
  assert.equal(reconciledBody.delegation.status, 'active');
  assert.equal(sentMessages.length, 1, 'reconciliation must not resend');
});

test(
  'non-admin user can access visible plugin settings.plugin without plugin management, and thread.top receives accurate isActive state',
  { timeout: 35_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-user-settings-web-'));
    const cwd = join(root, 'work');
    await mkdir(cwd, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    const entryFile = join(root, 'user-plugin-entry.js');
    await writeFile(
      entryFile,
      `export function register(host) {
  host.registerSlot('settings.plugin', (container) => {
    const el = document.createElement('div');
    el.setAttribute('data-testid', 'personal-plugin-settings');
    const title = document.createElement('div');
    title.textContent = 'Personal Notify & Binding Settings';
    const input = document.createElement('input');
    input.setAttribute('data-testid', 'personal-draft-input');
    el.appendChild(title);
    el.appendChild(input);
    container.appendChild(el);
    return {
      dispose() {
        window.__pierSettingsDisposeCount = (window.__pierSettingsDisposeCount || 0) + 1;
        el.remove();
      },
    };
  });
  host.registerSlot('thread.top', (container, ctx) => {
    const el = document.createElement('div');
    el.setAttribute('data-testid', 'thread-active-probe');
    const log = (window.__pierActiveHistory = window.__pierActiveHistory || []);
    const render = (c) => {
      el.setAttribute('data-active', String(c.isActive));
      el.setAttribute('data-session', c.session.id);
      el.textContent = 'active=' + String(c.isActive);
      if (log[log.length - 1] !== c.isActive) log.push(c.isActive);
    };
    render(ctx);
    container.appendChild(el);
    return {
      update(next) { render(next); },
      dispose() {
        log.push('disposed');
        el.remove();
      },
    };
  });
}\n`,
    );

    const userPlugin: PierPlugin = {
      protocolVersion: pluginProtocolVersion,
      id: 'user-settings-demo',
      name: 'Personal Demo Plugin',
      description: 'Personal preferences plugin',
      web: { entryFile },
      server(host) {
        host.registerRoutes(
          (rawApi) => {
            const api = rawApi as TestPluginApi;
            api.get('/user-settings-demo/ping', async () => ({ ok: true }));
          },
          { allowUserPrincipals: true },
        );
      },
    };

    const hub = await createPierHub({
      stateDir: join(root, 'hub'),
      webRoot: resolve('apps/web/dist'),
      plugins: [userPlugin],
      policy: {
        resolvePrincipal(req) {
          if (req.headers.authorization === 'Bearer user_alice_token') {
            return { id: 'alice', role: 'user' };
          }
          return undefined;
        },
      },
    });
    t.after(() => hub.close());
    const origin = await hub.listen();

    const aliceNode = createPierNode({
      stateDir: join(root, 'alice'),
      name: 'Alice Laptop',
      bindings: [{ adapter: fakeAdapter('codex', cwd), source: 'alice-src' }],
    });
    t.after(() => aliceNode.close());
    const code = (await hub.issuePairCode({ ownerId: 'alice', origin })).code;
    await aliceNode.pairWithCode({ origin, code });
    await waitFor(() => hub.hub.online(aliceNode.deviceId));
    await waitFor(
      async () => ((await hub.hub.store.get(aliceNode.deviceId))?.sessions.length ?? 0) > 0,
    );
    const localSessionId = (await hub.hub.store.get(aliceNode.deviceId))!.sessions[0].id;
    const publicSessionId = remoteSession(aliceNode.deviceId, localSessionId);

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: 'zh-CN' });
    page.setDefaultTimeout(8000);
    t.after(() => page.close());

    await page.goto(
      origin +
        '/#token=' +
        encodeURIComponent('user_alice_token') +
        '&session=' +
        encodeURIComponent(publicSessionId),
    );

    // 1. thread.top receives isActive=true once loaded on console view
    const probe = page.getByTestId('thread-active-probe');
    await probe.waitFor();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="thread-active-probe"]')
          ?.getAttribute('data-active') === 'true',
    );

    // 1b. On mobile viewports (<=760px), the session list root hides the workspace and MUST deactivate thread.top!
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '会话列表' }).click();
    await page.locator('.app-frame[data-mobile-layer="list"]').waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="thread-active-probe"]');
      return !el || el.getAttribute('data-active') === 'false';
    });
    // System back returns from the list root to the session it was opened from.
    await page.goBack();
    await page.locator('.app-frame[data-mobile-layer="detail"]').waitFor();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="thread-active-probe"]')
          ?.getAttribute('data-active') === 'true',
    );
    await page.setViewportSize({ width: 1280, height: 800 });

    // 2. Switching to Settings deactivates/disposes thread.top (no longer active while on settings page)
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('main', { name: '设置' }).waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="thread-active-probe"]');
      return !el || el.getAttribute('data-active') === 'false';
    });

    // 3. Normal user opens Plugins from Settings -> sees visible configurable plugin without admin install/uninstall
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '插件' })
      .click();
    const manager = page.getByRole('main', { name: '插件管理' });
    await manager.waitFor();
    const pluginItem = manager.getByTestId('plugin-user-settings-demo');
    await pluginItem.waitFor();
    assert.equal(await pluginItem.getByRole('button', { name: '安装' }).count(), 0);
    assert.equal(await pluginItem.getByRole('button', { name: '卸载' }).count(), 0);
    await pluginItem.getByRole('button', { name: '配置' }).click();
    await manager.getByTestId('personal-plugin-settings').waitFor();

    // 4. Switching browser tab back (window focus refetch of 403 /api/plugin-management)
    //    MUST NOT unmount personal settings slot or discard unsaved form drafts!
    const draftInput = manager.getByTestId('personal-draft-input');
    await draftInput.fill('unsaved rule draft');
    // Wait past QueryClient's 1500ms staleTime so window focus triggers a real background refetch!
    await delay(1600);
    const refetchPromise = page.waitForResponse(
      (resp) =>
        resp.url().includes('/api/plugin-management') &&
        (resp.status() === 403 || resp.status() === 404),
    );
    await page.evaluate(() => {
      window.dispatchEvent(new Event('visibilitychange'));
    });
    await refetchPromise;
    assert.equal(await draftInput.inputValue(), 'unsaved rule draft');
    assert.equal(
      await page.evaluate(
        () =>
          (window as unknown as { __pierSettingsDisposeCount?: number })
            .__pierSettingsDisposeCount ?? 0,
      ),
      0,
    );
  },
);

test('Matters resolve prevents supervisor-transfer race, reconciles delivery_unknown without resend, and strips forged PATCH fields', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-matters-resolve-hardening-'));
  const cwd = join(root, 'work');
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const now = new Date().toISOString();
  const sessionsMap = new Map<string, NativeSession>([
    [
      'sup_old',
      {
        nativeId: 'sup_old',
        title: 'Old Supervisor',
        cwd,
        updatedAt: now,
        activity: { state: 'idle' },
      },
    ],
    [
      'sup_new',
      {
        nativeId: 'sup_new',
        title: 'New Supervisor',
        cwd,
        updatedAt: now,
        activity: { state: 'idle' },
      },
    ],
    [
      'child_1',
      {
        nativeId: 'child_1',
        title: 'Child Worker',
        cwd,
        updatedAt: now,
        activity: { state: 'idle' },
      },
    ],
  ]);
  const sentMessages: Array<{ nativeId: string; text: string }> = [];

  let pauseNextChildDetailRead: { started: () => void; release: Promise<void> } | undefined;
  let pauseNextSend: { started: () => void; release: Promise<void> } | undefined;
  let failNextSendWithUnknown = false;

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessionsMap.values()];
    },
    async lookup(id) {
      const session = sessionsMap.get(id);
      if (!session) throw new Error('missing ' + id);
      return session;
    },
    async read(id) {
      if (id === 'child_1' && pauseNextChildDetailRead) {
        const hook = pauseNextChildDetailRead;
        pauseNextChildDetailRead = undefined;
        hook.started();
        await hook.release;
      }
      const session = await this.lookup(id);
      return { session, access: { mode: 'reply' }, messages: [] };
    },
    async send(id, text) {
      if (pauseNextSend) {
        const hook = pauseNextSend;
        pauseNextSend = undefined;
        hook.started();
        await hook.release;
      }
      if (failNextSendWithUnknown) {
        failNextSendWithUnknown = false;
        throw new PierError('delivery_unknown', 'remote node disconnected mid-send', 502);
      }
      sentMessages.push({ nativeId: id, text });
      return {
        nativeId: id,
        deliveredAt: new Date().toISOString(),
        turnId: 'turn-' + sentMessages.length,
      };
    },
  };

  const hubStateDir = join(root, 'hub');
  const hub = await createPierHub({
    stateDir: hubStateDir,
    bindings: [{ adapter, source: 'race-src' }],
    plugins: [createMattersPlugin({ coalesceMs: 50 })],
  });
  t.after(() => hub.close());
  await hub.app.ready();

  const authHeaders = { authorization: 'Bearer ' + hub.masterToken };
  const workspace = (
    await hub.app.inject({ method: 'GET', url: '/api/matters/workspace', headers: authHeaders })
  ).json() as { capabilities?: { serverEscalationResolve?: boolean } };
  assert.equal(workspace.capabilities?.serverEscalationResolve, true);

  const sessions = (
    await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: authHeaders })
  ).json().sessions as Array<{ id: string; nativeId: string }>;
  const supOldId = sessions.find((s) => s.nativeId === 'sup_old')!.id;
  const supNewId = sessions.find((s) => s.nativeId === 'sup_new')!.id;
  const childId = sessions.find((s) => s.nativeId === 'child_1')!.id;

  const matter = (
    await hub.app.inject({
      method: 'POST',
      url: '/api/matters',
      headers: authHeaders,
      payload: { title: 'Race & Recovery Matter' },
    })
  ).json() as { id: string };

  const del = (
    await hub.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: authHeaders,
      payload: {
        matterId: matter.id,
        supervisorSessionId: supOldId,
        childSessionId: childId,
        goal: 'Guard concurrent resolve',
      },
    })
  ).json() as { id: string };

  // 1a. Concurrent supervisor transfer while resolve is reading child detail rejects BEFORE sending to old supervisor
  const esc1 = (
    await hub.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${del.id}/escalate`,
      headers: authHeaders,
      payload: { reason: 'Transfer race', options: ['Go A', 'Go B'], toHuman: true },
    })
  ).json() as { escalationRevision: number };

  let detailReadStarted!: () => void;
  const detailReadStartedPromise = new Promise<void>((resolveFn) => {
    detailReadStarted = resolveFn;
  });
  let releaseDetailRead!: () => void;
  pauseNextChildDetailRead = {
    started: detailReadStarted,
    release: new Promise<void>((resolveFn) => {
      releaseDetailRead = resolveFn;
    }),
  };

  const resolvePromise1 = hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${del.id}/resolve`,
    headers: authHeaders,
    payload: {
      requestId: randomUUID(),
      escalationRevision: esc1.escalationRevision,
      optionIndex: 0,
      target: 'supervisor',
    },
  });
  await detailReadStartedPromise;

  const patchTransfer = await hub.app.inject({
    method: 'PATCH',
    url: `/api/matters/delegations/${del.id}`,
    headers: authHeaders,
    payload: { supervisorSessionId: supNewId },
  });
  assert.equal(patchTransfer.statusCode, 200);
  const transferredRev = (patchTransfer.json() as { escalationRevision: number })
    .escalationRevision;
  assert.equal(transferredRev, esc1.escalationRevision + 1);

  releaseDetailRead();
  const res1 = await resolvePromise1;
  assert.equal(res1.statusCode, 409);
  assert.equal(
    (res1.json() as { error: { code: string } }).error.code,
    'escalation_revision_mismatch',
  );
  assert.equal(sentMessages.length, 0);

  // 1b. While a resolve claim is in-flight sending, PATCH cannot transfer supervisor or modify options
  let sendStarted!: () => void;
  const sendStartedPromise = new Promise<void>((resolveFn) => {
    sendStarted = resolveFn;
  });
  let releaseSend!: () => void;
  pauseNextSend = {
    started: sendStarted,
    release: new Promise<void>((resolveFn) => {
      releaseSend = resolveFn;
    }),
  };

  const resolvePromise2 = hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${del.id}/resolve`,
    headers: authHeaders,
    payload: {
      requestId: randomUUID(),
      escalationRevision: transferredRev,
      optionIndex: 1,
      target: 'supervisor',
    },
  });
  await sendStartedPromise;

  const blockedTransfer = await hub.app.inject({
    method: 'PATCH',
    url: `/api/matters/delegations/${del.id}`,
    headers: authHeaders,
    payload: { supervisorSessionId: supOldId },
  });
  assert.equal(blockedTransfer.statusCode, 409);
  assert.equal(
    (blockedTransfer.json() as { error: { code: string } }).error.code,
    'escalation_resolve_in_progress',
  );

  const blockedOptions = await hub.app.inject({
    method: 'PATCH',
    url: `/api/matters/delegations/${del.id}`,
    headers: authHeaders,
    payload: {
      escalation: {
        reason: 'Transfer race',
        options: ['Tampered'],
        raisedBy: 'coordinator',
        raisedAt: now,
      },
    },
  });
  assert.equal(blockedOptions.statusCode, 409);
  assert.equal(
    (blockedOptions.json() as { error: { code: string } }).error.code,
    'escalation_resolve_in_progress',
  );

  const blockedResume = await hub.app.inject({
    method: 'PATCH',
    url: `/api/matters/delegations/${del.id}`,
    headers: authHeaders,
    payload: { status: 'active', resetAutoRounds: true, escalation: null },
  });
  assert.equal(blockedResume.statusCode, 409);
  assert.equal(blockedResume.json().error.code, 'escalation_resolve_in_progress');

  releaseSend();
  const res2 = await resolvePromise2;
  assert.equal(res2.statusCode, 200);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].nativeId, 'sup_new');
  assert.ok(sentMessages[0].text.includes('Go B'));

  // 5. HTTP PATCH strips client-supplied resolvedRequestId / resolvedTarget / resolvedOptionIndex / escalationRevision
  const escForge = (
    await hub.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${del.id}/escalate`,
      headers: authHeaders,
      payload: { reason: 'Forgery check', options: ['Real Option'], toHuman: true },
    })
  ).json() as { escalationRevision: number; escalation: { raisedAt: string } };
  const forgedReqId = randomUUID();
  const forgedPatch = await hub.app.inject({
    method: 'PATCH',
    url: `/api/matters/delegations/${del.id}`,
    headers: authHeaders,
    payload: {
      escalation: {
        reason: 'Forgery check',
        options: ['Real Option'],
        raisedBy: 'coordinator',
        raisedAt: escForge.escalation.raisedAt,
        escalationRevision: 999,
        resolvedRequestId: forgedReqId,
        resolvedTarget: 'child',
        resolvedOptionIndex: 0,
      },
    },
  });
  assert.equal(forgedPatch.statusCode, 200);
  const forgedDel = forgedPatch.json() as {
    escalationRevision: number;
    escalation?: { resolvedRequestId?: string; resolvedTarget?: string };
  };
  assert.equal(forgedDel.escalationRevision, escForge.escalationRevision);
  assert.equal(forgedDel.escalation?.resolvedRequestId, undefined);
  assert.equal(forgedDel.escalation?.resolvedTarget, undefined);

  // 2a. delivery_unknown preserves claim, subsequent resolve with new UUID queries /api/operations/:claimedId,
  //     stays delivery_unknown while unconfirmed, and settles WITHOUT resending once confirmed completed
  failNextSendWithUnknown = true;
  const reqUnknown1 = randomUUID();
  const resUnknown1 = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${del.id}/resolve`,
    headers: authHeaders,
    payload: {
      requestId: reqUnknown1,
      escalationRevision: escForge.escalationRevision,
      optionIndex: 0,
      target: 'child',
    },
  });
  assert.equal(resUnknown1.statusCode, 409);
  const bodyUnknown1 = resUnknown1.json() as {
    error: { code: string };
    requestId: string;
    pendingClaim: { requestId: string };
  };
  assert.equal(bodyUnknown1.error.code, 'delivery_unknown');
  assert.equal(bodyUnknown1.requestId, reqUnknown1);
  assert.equal(bodyUnknown1.pendingClaim.requestId, reqUnknown1);

  // Retry from supervisor view with a brand-new UUID while operation is still unknown ->
  // still returns delivery_unknown with original requestId, zero resend, and workspace exposes authoritative pendingEscalationClaim
  const resUnknownCheck = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${del.id}/resolve`,
    headers: authHeaders,
    payload: {
      requestId: randomUUID(),
      escalationRevision: escForge.escalationRevision,
      optionIndex: 0,
      target: 'supervisor',
    },
  });
  assert.equal(resUnknownCheck.statusCode, 409);
  const bodyUnknownCheck = resUnknownCheck.json() as {
    error: { code: string };
    requestId: string;
    pendingClaim: { requestId: string; target: string; optionIndex: number };
  };
  assert.equal(bodyUnknownCheck.error.code, 'delivery_unknown');
  assert.equal(bodyUnknownCheck.requestId, reqUnknown1);
  assert.equal(bodyUnknownCheck.pendingClaim.target, 'child');
  assert.equal(bodyUnknownCheck.pendingClaim.optionIndex, 0);
  assert.equal(sentMessages.length, 1);

  const wsWithPending = (
    await hub.app.inject({ method: 'GET', url: '/api/matters/workspace', headers: authHeaders })
  ).json() as {
    delegations: Array<{
      id: string;
      pendingEscalationClaim?: {
        requestId: string;
        escalationRevision: number;
        target: string;
        optionIndex: number;
      };
    }>;
  };
  assert.deepEqual(wsWithPending.delegations.find((d) => d.id === del.id)?.pendingEscalationClaim, {
    requestId: reqUnknown1,
    escalationRevision: escForge.escalationRevision,
    target: 'child',
    optionIndex: 0,
  });

  // Mark original operation completed in SendJournal (simulating remote confirmation while child is still running
  // and no post-send event has arrived yet) -> concurrent reconciliation settles ONCE without resending and keeps
  // status='active' (never misclassifying historical pre-send idle as post-send completion)
  const journalDb = new DatabaseSync(join(hubStateDir, 'pier.sqlite'));
  t.after(() => journalDb.close());
  journalDb
    .prepare("UPDATE sends SET state='completed', result=? WHERE id=?")
    .run(
      JSON.stringify({ nativeId: 'child_1', deliveredAt: now, turnId: 'turn-confirmed' }),
      reqUnknown1,
    );

  const [resReconciledA, resReconciledB] = await Promise.all([
    hub.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${del.id}/resolve`,
      headers: authHeaders,
      payload: {
        requestId: reqUnknown1,
        escalationRevision: escForge.escalationRevision,
        optionIndex: 0,
        target: 'child',
      },
    }),
    hub.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${del.id}/resolve`,
      headers: authHeaders,
      payload: {
        requestId: randomUUID(),
        escalationRevision: escForge.escalationRevision,
        optionIndex: 0,
        target: 'supervisor',
      },
    }),
  ]);
  assert.equal(resReconciledA.statusCode, 200);
  assert.ok(resReconciledB.statusCode === 200 || resReconciledB.statusCode === 409);
  const reconciledBody = resReconciledA.json() as {
    duplicate?: boolean;
    delegation: {
      status: string;
      autoRounds: number;
      escalation?: { resolvedRequestId?: string };
      pendingEscalationClaim?: unknown;
    };
  };
  assert.equal(reconciledBody.duplicate, true);
  assert.equal(reconciledBody.delegation.status, 'active');
  assert.equal(reconciledBody.delegation.autoRounds, 0);
  assert.equal(reconciledBody.delegation.escalation?.resolvedRequestId, reqUnknown1);
  assert.equal(reconciledBody.delegation.pendingEscalationClaim, undefined);
  assert.equal(sentMessages.length, 1);

  // 2b. delivery_unknown whose original operation is later confirmed failed -> releases claim and allows retry
  const escRetry = (
    await hub.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${del.id}/escalate`,
      headers: authHeaders,
      payload: { reason: 'Failed op recovery', options: ['Retry Now'], toHuman: true },
    })
  ).json() as { escalationRevision: number };
  failNextSendWithUnknown = true;
  const reqUnknownFail = randomUUID();
  const resUnknownFail = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${del.id}/resolve`,
    headers: authHeaders,
    payload: {
      requestId: reqUnknownFail,
      escalationRevision: escRetry.escalationRevision,
      optionIndex: 0,
      target: 'child',
    },
  });
  assert.equal(resUnknownFail.statusCode, 409);
  assert.equal(
    (resUnknownFail.json() as { error: { code: string } }).error.code,
    'delivery_unknown',
  );

  journalDb
    .prepare("UPDATE sends SET state='failed', result=? WHERE id=?")
    .run(
      JSON.stringify({ code: 'send_failed', message: 'confirmed failed', status: 500 }),
      reqUnknownFail,
    );

  // Reconciling with the SAME failed requestId (as Web "Verify Receipt" does) releases the claim
  // without re-sending with the failed UUID, returning a clear escalation_resolve_failed error
  const resVerifyFailed = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${del.id}/resolve`,
    headers: authHeaders,
    payload: {
      requestId: reqUnknownFail,
      escalationRevision: escRetry.escalationRevision,
      optionIndex: 0,
      target: 'child',
    },
  });
  assert.equal(resVerifyFailed.statusCode, 409);
  assert.equal(
    (resVerifyFailed.json() as { error: { code: string } }).error.code,
    'escalation_resolve_failed',
  );
  assert.equal(sentMessages.length, 1);
  // Workspace snapshot no longer carries the stale pendingEscalationClaim after release
  const wsAfterFailRelease = (
    await hub.app.inject({ method: 'GET', url: '/api/matters/workspace', headers: authHeaders })
  ).json() as {
    delegations: Array<{ id: string; pendingEscalationClaim?: unknown }>;
  };
  assert.equal(
    wsAfterFailRelease.delegations.find((d) => d.id === del.id)?.pendingEscalationClaim,
    undefined,
  );

  // Next active click with a fresh UUID now succeeds cleanly
  const reqRetryOk = randomUUID();
  const resRetryOk = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${del.id}/resolve`,
    headers: authHeaders,
    payload: {
      requestId: reqRetryOk,
      escalationRevision: escRetry.escalationRevision,
      optionIndex: 0,
      target: 'child',
    },
  });
  assert.equal(resRetryOk.statusCode, 200);
  assert.equal(
    (resRetryOk.json() as { delegation: { escalation?: { resolvedRequestId?: string } } })
      .delegation.escalation?.resolvedRequestId,
    reqRetryOk,
  );
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[1].nativeId, 'child_1');
  assert.ok(sentMessages[1].text.includes('Retry Now'));

  // Exiting needs-human with escalation: null (as MatterDrawer "Mark Completed" / "Resume" does)
  // succeeds even when an escalation claim is stuck in delivery_unknown, while supervisor transfer stays blocked
  const escDrawer = (
    await hub.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${del.id}/escalate`,
      headers: authHeaders,
      payload: { reason: 'Drawer exit check', options: ['Opt X'], toHuman: true },
    })
  ).json() as { escalationRevision: number };
  failNextSendWithUnknown = true;
  const resDrawerUnknown = await hub.app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${del.id}/resolve`,
    headers: authHeaders,
    payload: {
      requestId: randomUUID(),
      escalationRevision: escDrawer.escalationRevision,
      optionIndex: 0,
      target: 'child',
    },
  });
  assert.equal(resDrawerUnknown.statusCode, 409);
  assert.equal(
    (resDrawerUnknown.json() as { error: { code: string } }).error.code,
    'delivery_unknown',
  );

  // Transferring supervisor while exiting with escalation: null is still blocked
  const blockedExitTransfer = await hub.app.inject({
    method: 'PATCH',
    url: `/api/matters/delegations/${del.id}`,
    headers: authHeaders,
    payload: { status: 'active', supervisorSessionId: supOldId, escalation: null },
  });
  assert.equal(blockedExitTransfer.statusCode, 409);

  // Explicit exit to active with escalation: null clears escalation & claim cleanly
  // (observeDelegationResumed immediately advances the already-idle child to reviewing)
  const drawerResume = await hub.app.inject({
    method: 'PATCH',
    url: `/api/matters/delegations/${del.id}`,
    headers: authHeaders,
    payload: { status: 'active', resetAutoRounds: true, escalation: null },
  });
  assert.equal(drawerResume.statusCode, 200);
  const drawerResumeBody = drawerResume.json() as {
    status: string;
    escalation?: unknown;
    pendingEscalationClaim?: unknown;
  };
  assert.equal(drawerResumeBody.status, 'reviewing');
  assert.equal(drawerResumeBody.escalation, undefined);
  assert.equal(drawerResumeBody.pendingEscalationClaim, undefined);
});

test('Matters plugin degrades cleanly on legacy v1 host without captureSubject/requestAs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-matters-legacy-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const app = Fastify({ logger: false });
  app.setErrorHandler((error, req, reply) => {
    const native = error instanceof PierError;
    const status = native ? error.status : 500;
    const code = native ? error.code : 'internal_error';
    reply.status(status).send({
      error: { code, message: native ? error.message : 'internal error' },
      requestId: req.id,
    });
  });

  // Simulate an older v1 Pier host that lacks captureSubject and requestAs
  const legacyHost = {
    stateDir: root,
    options: {},
    registerAgentTool() {},
    registerRoutes(mount: (api: unknown) => void) {
      app.register(
        async (scoped) => {
          mount(scoped);
        },
        { prefix: '/api' },
      );
    },
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' as const }),
    authorizeResource: async () => true,
    registerAttentionProvider() {},
    emitPluginEvent() {},
    onEvent: () => () => {},
    onHumanSendLifecycle: () => () => {},
    onSessionCreated: () => () => {},
    registerCreatePromptContributor() {},
    registerSendPromptContributor() {},
    notifyWorkspaceChange() {},
    listSessions: async () => ({ sessions: [], revision: 1, devices: [] }),
    async readSession() {
      throw new PierError('not_found', 'not found', 404);
    },
    // readOperation is a hard host entry contract for matters (8885f9d6). This
    // fixture models the real daemon host (plugin-host.ts): a missing operation
    // resolves to undefined, which CallbackDelivery.lookup maps to
    // unconfirmed/operation_not_found. The fixture still lacks
    // captureSubject/requestAs, the v1 degradation exercised below.
    async readOperation() {
      return undefined;
    },
    async readSessionConfiguration() {
      throw new PierError('not_found', 'not found', 404);
    },
    async inspectCreationCapabilities() {
      return { canCreate: false, supportsPierMcp: false };
    },
    async createSession() {
      throw new PierError('unsupported', 'unsupported', 501);
    },
    async sendCallbackMessage() {
      throw new PierError('unsupported', 'unsupported', 501);
    },
    listDevices: () => [],
  } as unknown as PierPluginServerHost;

  const plugin = createMattersPlugin({ coalesceMs: 50 });
  const handle = await plugin.server!(legacyHost);
  t.after(async () => {
    await handle?.close?.();
    await app.close();
  });
  await app.ready();

  // Workspace snapshot explicitly advertises serverEscalationResolve: false
  const wsRes = await app.inject({ method: 'GET', url: '/api/matters/workspace' });
  assert.equal(wsRes.statusCode, 200);
  assert.equal(
    (wsRes.json() as { capabilities?: { serverEscalationResolve?: boolean } }).capabilities
      ?.serverEscalationResolve,
    false,
  );

  // Creating a matter + escalated delegation and calling /resolve returns 501 host_upgrade_required (not 500 TypeError)
  const matter = (
    await app.inject({
      method: 'POST',
      url: '/api/matters',
      payload: { title: 'Legacy Host Matter' },
    })
  ).json() as { id: string };
  const del = (
    await app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      payload: {
        matterId: matter.id,
        supervisorSessionId: 'codex.src.sup',
        childSessionId: 'codex.src.child',
        goal: 'Legacy test',
      },
    })
  ).json() as { id: string };
  const esc = (
    await app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${del.id}/escalate`,
      payload: { reason: 'Need choice', options: ['Option 1'], toHuman: true },
    })
  ).json() as { escalationRevision: number };

  const resolveRes = await app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${del.id}/resolve`,
    payload: {
      requestId: randomUUID(),
      escalationRevision: esc.escalationRevision,
      optionIndex: 0,
      target: 'child',
    },
  });
  assert.equal(resolveRes.statusCode, 501);
  assert.equal(
    (resolveRes.json() as { error: { code: string } }).error.code,
    'host_upgrade_required',
  );
});

test('PWA sw.js notificationclick only reuses top-level main console windows and ignores /examples/, /vue/, /share/ subpages', async () => {
  const swSource = await readFile(resolve('apps/web/src/pwa/sw.js'), 'utf8');
  const listeners = new Map<string, (event: unknown) => void>();
  const openedUrls: string[] = [];
  const focusedUrls: string[] = [];
  const postedMessages: unknown[] = [];

  let mockClients: Array<{
    url: string;
    frameType?: string;
    postMessage(msg: unknown): void;
    navigate(url: string): Promise<void>;
    focus(): Promise<void>;
  }> = [];

  const sandbox = {
    URL,
    URLSearchParams,
    self: {
      registration: {
        scope: 'https://pier.example.com/',
        showNotification: async () => {},
      },
      skipWaiting: () => {},
      clients: {
        claim: async () => {},
        matchAll: async () => mockClients,
        openWindow: async (url: string) => {
          openedUrls.push(url);
        },
      },
      addEventListener(type: string, fn: (event: unknown) => void) {
        listeners.set(type, fn);
      },
    },
  };
  vm.runInNewContext(swSource, sandbox);
  const onClick = listeners.get('notificationclick');
  assert.ok(onClick, 'sw.js must register notificationclick');

  const makeClient = (url: string, frameType = 'top-level') => ({
    url,
    frameType,
    postMessage(msg: unknown) {
      postedMessages.push({ url, msg });
    },
    async navigate() {},
    async focus() {
      focusedUrls.push(url);
    },
  });

  // 1. Only subpages, real #share=... pages & nested iframes open -> must NOT reuse them, must openWindow
  mockClients = [
    makeClient('https://pier.example.com/examples/'),
    makeClient('https://pier.example.com/vue/'),
    makeClient('https://pier.example.com/share/abc123'),
    makeClient('https://pier.example.com/#share=abc123'),
    makeClient('https://pier.example.com/', 'nested'),
  ];
  let waitPromise: Promise<unknown> | undefined;
  onClick({
    notification: {
      close() {},
      data: { sessionId: 'codex.src.sess-42' },
    },
    waitUntil(p: Promise<unknown>) {
      waitPromise = p;
    },
  });
  await waitPromise;
  assert.deepEqual(focusedUrls, []);
  assert.deepEqual(openedUrls, ['https://pier.example.com/#session=codex.src.sess-42']);

  // 2. Top-level main console window present alongside subpages -> reuses main console window
  openedUrls.length = 0;
  mockClients = [
    makeClient('https://pier.example.com/share/abc123'),
    makeClient('https://pier.example.com/?view=console#session=old'),
  ];
  onClick({
    notification: {
      close() {},
      data: { sessionId: 'codex.src.sess-99' },
    },
    waitUntil(p: Promise<unknown>) {
      waitPromise = p;
    },
  });
  await waitPromise;
  assert.deepEqual(openedUrls, []);
  assert.deepEqual(focusedUrls, ['https://pier.example.com/?view=console#session=old']);
  assert.equal(postedMessages.length, 1);
});

test('Matters PATCH emits fresh delegation.escalated when escalationRevision changes while already needs-human', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-patch-esc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const app = Fastify();
  const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const host = {
    pluginId: 'matters',
    stateDir: dir,
    registerRoutes(register: (api: unknown) => void) {
      app.register(
        async (api) => {
          register(api);
        },
        { prefix: '/api' },
      );
    },
    registerAgentTool() {},
    registerSessionHook() {},
    registerAttentionProvider() {},
    onEvent: () => () => {},
    onHumanSendLifecycle: () => () => {},
    onSessionCreated: () => () => {},
    registerCreatePromptContributor() {},
    registerSendPromptContributor() {},
    listSessions: async () => ({ sessions: [], revision: 1, devices: [] }),
    emitPluginEvent(event: { type: string; payload: Record<string, unknown> }) {
      emitted.push(event);
    },
    notifyWorkspaceChange() {},
    log() {},
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' as const }),
    authorizeResource: async () => true,
    workspace: () => ({ role: 'hub' as const, workspaceId: 'ws-patch-esc', deviceId: 'local' }),
    onWorkspaceChange: () => () => {},
    captureSubject: () => ({ id: 'admin', role: 'admin' as const }),
    requestAs: async () => ({}),
    // Faithful to plugin-host.ts:75-89: unknown operation -> undefined.
    async readOperation() {
      return undefined;
    },
    watchEvents: () => () => {},
    async resolveSession(id: string) {
      return {
        id,
        nativeId: id,
        agent: 'codex',
        title: id,
        cwd: dir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' as const },
      };
    },
    async inspectCreationCapabilities() {
      return { canCreate: false, supportsPierMcp: false };
    },
    async createSession() {
      throw new PierError('unsupported', 'unsupported', 501);
    },
    async sendCallbackMessage() {
      throw new PierError('unsupported', 'unsupported', 501);
    },
    listDevices: () => [],
  } as unknown as PierPluginServerHost;

  const plugin = createMattersPlugin({ coalesceMs: 50 });
  const handle = await plugin.server!(host);
  t.after(async () => {
    await handle?.close?.();
    await app.close();
  });
  await app.ready();

  const matter = (
    await app.inject({
      method: 'POST',
      url: '/api/matters',
      payload: { title: 'Patch Esc Matter' },
    })
  ).json() as { id: string };
  const del = (
    await app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      payload: {
        matterId: matter.id,
        supervisorSessionId: 'codex.src.sup-1',
        childSessionId: 'codex.src.child-1',
        goal: 'Original goal',
      },
    })
  ).json() as { id: string };

  const esc = (
    await app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${del.id}/escalate`,
      payload: { reason: 'Need choice', options: ['Option A', 'Option B'], toHuman: true },
    })
  ).json() as { escalationRevision: number; escalation: { raisedAt: string } };
  assert.equal(esc.escalationRevision, 1);
  assert.equal(
    emitted.filter((e) => e.type === 'delegation.escalated').length,
    1,
    'initial escalation emits rev 1 event',
  );

  // PATCH options while already needs-human -> bumps escalationRevision to 2 AND emits fresh delegation.escalated!
  const patchedOpts = (
    await app.inject({
      method: 'PATCH',
      url: `/api/matters/delegations/${del.id}`,
      payload: {
        escalation: {
          reason: 'Updated choice',
          options: ['Option B', 'Option A'],
          raisedBy: 'coordinator',
          raisedAt: esc.escalation.raisedAt,
        },
      },
    })
  ).json() as { escalationRevision: number };
  assert.equal(patchedOpts.escalationRevision, 2);
  const escEventsAfterOpts = emitted.filter((e) => e.type === 'delegation.escalated');
  assert.equal(escEventsAfterOpts.length, 2);
  assert.equal(escEventsAfterOpts[1]!.payload.escalationRevision, 2);

  // PATCH unrelated goal field without changing options/supervisor -> must NOT emit duplicate escalation event!
  const patchedGoal = (
    await app.inject({
      method: 'PATCH',
      url: `/api/matters/delegations/${del.id}`,
      payload: { goal: 'Clarified goal' },
    })
  ).json() as { escalationRevision: number };
  assert.equal(patchedGoal.escalationRevision, 2);
  assert.equal(emitted.filter((e) => e.type === 'delegation.escalated').length, 2);
});

test('addRuntimeEntries deduplicates multi-instance ACP runtimes in place after runtime-packages directory is cleared and reinstalled', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-rt-reinstall-multi-'));
  const stateDir = join(root, 'state');
  const fakeBin = join(root, 'bin');
  const pkgTemplate = join(root, 'pkg-template');
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(fakeBin, { recursive: true });
  await mkdir(pkgTemplate, { recursive: true });
  const pkgJson = JSON.stringify({
    name: '@ai-pier/runtime-acp',
    type: 'module',
    exports: './index.js',
  });
  const pkgEntry = `export default {
  protocolVersion: 1,
  id: 'acp',
  label: 'Generic ACP',
  identify(options) {
    const preset = typeof options.preset === 'string' ? options.preset : '';
    const id = 'acp-' + (preset || 'custom');
    const defaultLabel = preset === 'gemini' ? 'Gemini CLI' : preset === 'opencode' ? 'OpenCode' : id;
    const label = typeof options.label === 'string' && options.label.trim() ? options.label : defaultLabel;
    return { id, label };
  },
  create({ options }) {
    const preset = typeof options.preset === 'string' ? options.preset : 'custom';
    return {
      source: preset,
      adapter: {
        agent: 'acp-' + preset,
        async list() { return []; },
        async lookup() { throw new Error('not found'); },
        async read() { throw new Error('not found'); },
        async send() { return { nativeId: 'n1' }; },
      },
    };
  },
};\n`;
  await writeFile(join(pkgTemplate, 'package.json'), pkgJson);
  await writeFile(join(pkgTemplate, 'index.js'), pkgEntry);

  // Fake npm binary that installs @ai-pier/runtime-acp from pkgTemplate into --prefix target
  const fakeNpm = join(fakeBin, 'npm');
  await writeFile(
    fakeNpm,
    `#!/usr/bin/env bash
set -euo pipefail
prefix=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--prefix" ]; then
    prefix="$2"
    shift 2
  else
    shift
  fi
done
target="$prefix/node_modules/@ai-pier/runtime-acp"
mkdir -p "$target"
cp "${pkgTemplate}/package.json" "$target/package.json"
cp "${pkgTemplate}/index.js" "$target/index.js"
`,
  );
  await chmod(fakeNpm, 0o755);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
  };
  delete env.PIER_RUNTIME_CONFIG;

  // 1. Register both gemini (with custom label) and opencode
  await addRuntimeEntries(stateDir, ['gemini'], { options: { label: 'Work Gemini' }, env });
  await addRuntimeEntries(stateDir, ['opencode'], { env });

  // 2. Delete runtime-packages directory to simulate cleared/rebuilt package cache
  await rm(join(stateDir, 'runtime-packages'), { recursive: true, force: true });

  // 3. Re-add gemini -> reinstalls @ai-pier/runtime-acp and updates existing acp-gemini in place (NO duplicate!)
  const reinstalled = await addRuntimeEntries(stateDir, ['gemini'], { env });
  assert.equal(reinstalled.added[0].id, 'acp-gemini');
  assert.equal(reinstalled.added[0].label, 'Work Gemini');
  assert.equal(reinstalled.added[0].updated, true);

  const listed = await listRuntimeEntries(stateDir, env);
  assert.deepEqual(
    listed.entries.map((entry) => ({ id: entry.id, label: entry.label })),
    [
      { id: 'acp-gemini', label: 'Work Gemini' },
      { id: 'acp-opencode', label: 'OpenCode' },
    ],
  );

  // 4. loadRuntimes succeeds cleanly with both deduplicated instances
  const loaded = await loadRuntimes(stateDir, env, () => ({
    access: () => undefined,
    remember: () => {},
    servers: () => ({}),
  }));
  assert.deepEqual(
    loaded.map((b) => b.adapter.agent),
    ['acp-gemini', 'acp-opencode'],
  );
});
