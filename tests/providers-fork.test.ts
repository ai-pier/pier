import { openSessionMenu } from './helpers/mobile-nav.ts';
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect, promisify } from 'node:util';
import test from 'node:test';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { loadProviderExtensions } from '../apps/daemon/src/provider-extensions.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import {
  PierError,
  nativeProviderId,
  type Adapter,
  type Message,
  type NativeSession,
  type SessionProviderResolver,
} from '../packages/core/src/index.ts';

const execFile = promisify(execFileCallback);
const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const webRoot = fileURLToPath(new URL('../apps/web/dist/', import.meta.url));

async function expectClientError(promise: Promise<unknown>, status: number, code?: string) {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof PierClientError, 'expected PierClientError, got ' + err);
    assert.equal(err.status, status);
    if (code) assert.equal(err.code, code);
    return true;
  });
}

async function startMockGateway() {
  const requests: Array<{ url: string; auth?: string; apiKey?: string; custom?: string }> = [];
  const server = createServer((req, res) => {
    requests.push({
      url: req.url ?? '',
      auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      apiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
      custom:
        typeof req.headers['x-route-tag'] === 'string' ? req.headers['x-route-tag'] : undefined,
    });
    if (req.url === '/v1/models' || req.url === '/models') {
      if (req.headers.authorization === 'Bearer bad-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'proxy-gpt-5.4', display_name: 'Proxy GPT 5.4' },
            { id: 'proxy-claude-4.5', display_name: 'Proxy Claude 4.5' },
          ],
        }),
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  return {
    baseUrl,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function createProviderFixture(
  projectDir: string,
  codexProviders: SessionProviderResolver,
  claudeProviders: SessionProviderResolver,
) {
  const codexSessions = new Map<string, NativeSession>([
    [
      'codex-native-1',
      {
        nativeId: 'codex-native-1',
        title: '原生 Codex 核心任务',
        cwd: projectDir,
        updatedAt: '2026-12-15T09:00:00.000Z',
        activity: { state: 'idle' },
      },
    ],
  ]);
  const claudeSessions = new Map<string, NativeSession>([
    [
      'claude-native-1',
      {
        nativeId: 'claude-native-1',
        title: '原生 Claude 架构评审',
        cwd: projectDir,
        updatedAt: '2026-12-15T08:50:00.000Z',
        activity: { state: 'idle' },
      },
    ],
  ]);
  const messages = new Map<string, Message[]>([
    [
      'codex-native-1',
      [
        { id: 'c1', role: 'user', text: '先检查当前接口协议', at: '2026-12-15T08:58:00.000Z' },
        { id: 'c2', role: 'assistant', text: '已完成协议核对。', at: '2026-12-15T08:59:00.000Z' },
      ],
    ],
    [
      'claude-native-1',
      [
        { id: 'l1', role: 'user', text: '评审状态机边界', at: '2026-12-15T08:48:00.000Z' },
        {
          id: 'l2',
          role: 'assistant',
          text: '状态机边界无竞争风险。',
          at: '2026-12-15T08:49:00.000Z',
        },
      ],
    ],
  ]);
  const forkCalls: Array<{
    agent: string;
    source: string;
    forked: string;
    provider: string;
    model?: string;
    text?: string;
  }> = [];

  const codexSource = 'codex.000000000000000000000001';
  const claudeSource = 'claude.000000000000000000000002';

  const codexAdapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    forkRequiresPrompt: false,
    sessionProvider: (nativeId) => codexProviders.assigned(nativeId),
    createModels: async () => ({
      controls: { model: true, effort: false },
      current: { model: 'native-codex-default' },
      models: [{ id: 'native-codex-default', name: 'Native Codex', efforts: [], isDefault: true }],
    }),
    list: async () => [...codexSessions.values()],
    lookup: async (nativeId) => {
      const found = codexSessions.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'missing', 404);
      return found;
    },
    read: async (nativeId) => {
      const found = codexSessions.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'missing', 404);
      return {
        session: found,
        access: { mode: 'reply' },
        canConfigureReply: true,
        messages: messages.get(nativeId) ?? [],
      };
    },
    create: async (cwd, text, _images, settings) => {
      const target = settings?.provider ?? nativeProviderId;
      const resolved = await codexProviders.resolve(target, ['openai-responses']);
      await resolved.release?.();
      const nativeId = 'codex-created-' + randomUUID().slice(0, 8);
      codexSessions.set(nativeId, {
        nativeId,
        title: text.slice(0, 40) || '新建 Codex 会话',
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      messages.set(nativeId, [{ id: 'm1', role: 'user', text, at: new Date().toISOString() }]);
      if (resolved.profile.mode === 'proxy') codexProviders.remember(nativeId, resolved.profile.id);
      return { nativeId, turnId: 'turn-create' };
    },
    fork: async (nativeId, options) => {
      const orig = codexSessions.get(nativeId);
      if (!orig) throw new PierError('session_not_found', 'missing', 404);
      const target =
        options.settings?.provider ?? codexProviders.assigned(nativeId) ?? nativeProviderId;
      const resolved = await codexProviders.resolve(target, ['openai-responses']);
      await resolved.release?.();
      const forkedId = 'codex-fork-' + randomUUID().slice(0, 8);
      codexSessions.set(forkedId, {
        ...orig,
        nativeId: forkedId,
        title: orig.title + ' · Fork',
        updatedAt: new Date().toISOString(),
      });
      const cloned = [...(messages.get(nativeId) ?? [])];
      if (options.text?.trim()) {
        cloned.push({
          id: 'fork-msg-' + cloned.length,
          role: 'user',
          text: options.text,
          at: new Date().toISOString(),
        });
      }
      messages.set(forkedId, cloned);
      if (resolved.profile.mode === 'proxy') codexProviders.remember(forkedId, resolved.profile.id);
      forkCalls.push({
        agent: 'codex',
        source: nativeId,
        forked: forkedId,
        provider: resolved.profile.id,
        model: options.settings?.model ?? resolved.profile.defaultModel,
        text: options.text,
      });
      return { nativeId: forkedId, ...(options.text?.trim() && { turnId: 'turn-fork' }) };
    },
    send: async (nativeId, text) => {
      const list = messages.get(nativeId) ?? [];
      list.push({ id: 'u-' + list.length, role: 'user', text, at: new Date().toISOString() });
      messages.set(nativeId, list);
      return { nativeId, turnId: 'turn-send-' + list.length };
    },
  };

  const claudeAdapter: Adapter = {
    agent: 'claude',
    supportedWireApis: ['anthropic-messages'],
    forkRequiresPrompt: true,
    sessionProvider: (nativeId) => claudeProviders.assigned(nativeId),
    createModels: async () => ({
      controls: { model: true, effort: false },
      current: { model: 'native-claude-default' },
      models: [
        { id: 'native-claude-default', name: 'Native Claude', efforts: [], isDefault: true },
      ],
    }),
    list: async () => [...claudeSessions.values()],
    lookup: async (nativeId) => {
      const found = claudeSessions.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'missing', 404);
      return found;
    },
    read: async (nativeId) => {
      const found = claudeSessions.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'missing', 404);
      return {
        session: found,
        access: { mode: 'reply' },
        canConfigureReply: true,
        messages: messages.get(nativeId) ?? [],
      };
    },
    fork: async (nativeId, options) => {
      const orig = claudeSessions.get(nativeId);
      if (!orig) throw new PierError('session_not_found', 'missing', 404);
      const target =
        options.settings?.provider ?? claudeProviders.assigned(nativeId) ?? nativeProviderId;
      const resolved = await claudeProviders.resolve(target, ['anthropic-messages']);
      await resolved.release?.();
      const forkedId = 'claude-fork-' + randomUUID().slice(0, 8);
      claudeSessions.set(forkedId, {
        ...orig,
        nativeId: forkedId,
        title: orig.title + ' · Fork',
        updatedAt: new Date().toISOString(),
      });
      messages.set(forkedId, [
        ...(messages.get(nativeId) ?? []),
        {
          id: 'cf-' + randomUUID().slice(0, 6),
          role: 'user',
          text: options.text ?? '',
          at: new Date().toISOString(),
        },
      ]);
      if (resolved.profile.mode === 'proxy')
        claudeProviders.remember(forkedId, resolved.profile.id);
      forkCalls.push({
        agent: 'claude',
        source: nativeId,
        forked: forkedId,
        provider: resolved.profile.id,
        model: options.settings?.model ?? resolved.profile.defaultModel,
        text: options.text,
      });
      return { nativeId: forkedId, turnId: 'claude-fork-turn' };
    },
    create: async (cwd, text, _images, settings) => {
      const target = settings?.provider ?? nativeProviderId;
      const resolved = await claudeProviders.resolve(target, ['anthropic-messages']);
      await resolved.release?.();
      const createdId = 'claude-new-' + randomUUID().slice(0, 8);
      claudeSessions.set(createdId, {
        nativeId: createdId,
        cwd,
        title: text.slice(0, 24) || 'New Claude Session',
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      messages.set(createdId, [{ id: 'cn-1', role: 'user', text, at: new Date().toISOString() }]);
      if (resolved.profile.mode === 'proxy')
        claudeProviders.remember(createdId, resolved.profile.id);
      return { nativeId: createdId, turnId: 'turn-create-claude' };
    },
    send: async (nativeId, text) => {
      const list = messages.get(nativeId) ?? [];
      list.push({ id: 'u-' + list.length, role: 'user', text, at: new Date().toISOString() });
      messages.set(nativeId, list);
      return { nativeId, turnId: 'turn-claude-' + list.length };
    },
  };

  return {
    codexSource,
    claudeSource,
    codexSessionId: `${codexSource}.codex-native-1`,
    claudeSessionId: `${claudeSource}.claude-native-1`,
    forkCalls,
    bindings: [
      { source: codexSource, label: 'Codex', adapter: codexAdapter },
      { source: claudeSource, label: 'Claude Code', adapter: claudeAdapter },
    ],
  };
}

test('ProviderStore enforces secret redaction, 0600 permissions, validation, probe, and reserved translator hook', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-providers-store-'));
  const gateway = await startMockGateway();
  try {
    const store = new ProviderStore(dir, { MY_PROXY_KEY: 'env-secret-value' });

    // Built-in native profile always present and immutable
    assert.equal(store.list().length, 1);
    assert.equal(store.list()[0].id, 'native');
    assert.throws(
      () => store.remove('native'),
      (err: unknown) => err instanceof PierError && err.status === 400,
    );

    // Reject credentials in URL or publicHeaders
    assert.throws(
      () =>
        store.upsert({
          id: 'bad-url',
          label: 'Bad',
          wireApi: 'openai-responses',
          baseUrl: 'http://user:pass@127.0.0.1:4000/v1',
        }),
      (err: unknown) => err instanceof PierError && err.code === 'invalid_provider',
    );
    assert.throws(
      () =>
        store.upsert({
          id: 'bad-header',
          label: 'Bad',
          wireApi: 'openai-responses',
          baseUrl: gateway.baseUrl,
          publicHeaders: { Authorization: 'Bearer leak' },
        }),
      (err: unknown) => err instanceof PierError && err.code === 'invalid_provider',
    );

    // Upsert proxy with inline key: file mode 0600, secret never returned in public profile or JSON/inspect
    const saved = store.upsert({
      id: 'local-gateway',
      label: 'Local Gateway',
      wireApi: 'openai-responses',
      baseUrl: gateway.baseUrl,
      defaultModel: 'proxy-gpt-5.4',
      publicHeaders: { 'X-Route-Tag': 'dev-canary' },
      apiKey: 'super-secret-inline-key',
    });
    assert.equal(saved.id, 'local-gateway');
    assert.equal(saved.hasCredentials, true);
    assert.equal('apiKey' in saved, false);
    assert.equal((await stat(store.file)).mode & 0o777, 0o600);

    const resolved = await store.resolve('local-gateway', ['openai-responses']);
    assert.equal(resolved.apiKey, 'super-secret-inline-key');
    assert.equal(JSON.stringify(resolved).includes('super-secret-inline-key'), false);
    assert.equal(inspect(resolved).includes('super-secret-inline-key'), false);

    // Probe hits /models with auth + custom header and discovers models
    const probe = await store.probe('local-gateway');
    assert.equal(probe.ok, true);
    assert.equal(probe.status, 200);
    assert.deepEqual(probe.models, ['proxy-gpt-5.4', 'proxy-claude-4.5']);
    assert.equal(gateway.requests[0].auth, 'Bearer super-secret-inline-key');
    assert.equal(gateway.requests[0].custom, 'dev-canary');

    // Cross-protocol check: without translator -> 409 provider_wire_mismatch
    store.upsert({
      id: 'chat-only',
      label: 'Chat Gateway',
      wireApi: 'openai-chat',
      baseUrl: gateway.baseUrl,
      apiKeyEnv: 'MY_PROXY_KEY',
    });
    await assert.rejects(
      store.resolve('chat-only', ['anthropic-messages']),
      (err: unknown) =>
        err instanceof PierError && err.code === 'provider_wire_mismatch' && err.status === 409,
    );

    // Register reserved ProviderTranslator hook -> cross-protocol resolve succeeds & calls release()
    let released = false;
    store.registerTranslator({
      fromWireApi: 'anthropic-messages',
      toWireApi: 'openai-chat',
      async prepare(upstream) {
        assert.equal(upstream.apiKey, 'env-secret-value');
        return {
          baseUrl: 'http://127.0.0.1:49999',
          apiKey: 'translated-local-token',
          release: () => {
            released = true;
          },
        };
      },
    });
    const translated = await store.resolve('chat-only', ['anthropic-messages']);
    assert.equal(translated.profile.wireApi, 'anthropic-messages');
    assert.equal(translated.profile.baseUrl, 'http://127.0.0.1:49999');
    assert.equal(translated.apiKey, 'translated-local-token');
    assert.equal(JSON.stringify(translated).includes('translated-local-token'), false);
    await translated.release?.();
    assert.equal(released, true);
  } finally {
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Provider CRUD, Fork switching, 409 fork_required, share isolation, CLI, and Playwright E2E', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-providers-e2e-'));
  const projectDir = await mkdtemp(join(tmpdir(), 'pier-providers-proj-'));
  const gateway = await startMockGateway();
  const journal = new SendJournal(stateDir);
  const providers = new ProviderStore(stateDir, process.env);
  const fixture = createProviderFixture(
    projectDir,
    providers.forSource(journal.sessionProviders('codex.000000000000000000000001')),
    providers.forSource(journal.sessionProviders('claude.000000000000000000000002')),
  );
  const service = new PierService(fixture.bindings, () => true);
  const app = buildServer({ service, journal, providers, webRoot });

  try {
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const port = new URL(baseUrl).port;
    const owner = new PierClient({ baseUrl, token: journal.token });

    // 0. Provider extension loading (provider-extensions.json) with dynamic credentials & custom model discovery
    const extModulePath = join(stateDir, 'example-gateway-ext.mjs');
    const extConfigPath = join(stateDir, 'provider-extensions.json');
    await writeFile(
      extModulePath,
      `export default {
        protocolVersion: 1,
        id: 'corp-router-ext',
        label: 'Example Router Extension',
        create({ options }) {
          return {
            providers: [
              {
                id: 'ext-responses-gw',
                label: '扩展路由网关',
                wireApi: 'openai-responses',
                baseUrl: options.baseUrl,
                resolveCredentials: async () => ({
                  apiKey: 'ephemeral-ext-token',
                  publicHeaders: { 'X-Ext-Origin': 'plugin' },
                }),
                listModels: async () => [
                  { id: 'ext-model-alpha', name: 'Ext Model Alpha' },
                  { id: 'ext-model-beta', name: 'Ext Model Beta' },
                ],
              },
            ],
          };
        },
      };`,
    );
    await writeFile(
      extConfigPath,
      JSON.stringify([{ module: extModulePath, options: { baseUrl: gateway.baseUrl } }]),
    );
    const loadedExtIds = await loadProviderExtensions(stateDir, process.env, providers);
    assert.deepEqual(loadedExtIds, ['corp-router-ext']);

    // 1. Runtime capabilities expose canFork & supportedWireApis
    const runtimes = await owner.runtimes();
    const codexRt = runtimes.find((r) => r.id === 'codex');
    const claudeRt = runtimes.find((r) => r.id === 'claude');
    assert.equal(codexRt?.canFork, true);
    assert.deepEqual(codexRt?.supportedWireApis, ['openai-responses']);
    assert.equal(claudeRt?.canFork, true);
    assert.deepEqual(claudeRt?.supportedWireApis, ['anthropic-messages']);

    // Extension gateway is listed with source='extension', serves live listModels(), and cannot be mutated via HTTP
    const listedWithExt = await owner.providers();
    const extProfile = listedWithExt.find((p) => p.id === 'ext-responses-gw');
    assert.equal(extProfile?.source, 'extension');
    assert.equal(extProfile?.extensionId, 'corp-router-ext');
    assert.equal(extProfile?.hasCredentials, true);
    assert.equal('apiKey' in (extProfile ?? {}), false);
    const extModels = await owner.providerModels('ext-responses-gw');
    assert.deepEqual(
      extModels.models.map((m) => m.id),
      ['ext-model-alpha', 'ext-model-beta'],
    );
    await expectClientError(owner.deleteProvider('ext-responses-gw'), 409, 'extension_managed');
    await expectClientError(
      owner.upsertProvider({
        id: 'ext-responses-gw',
        label: 'Overwrite Attempt',
        wireApi: 'openai-responses',
        baseUrl: gateway.baseUrl,
      }),
      409,
      'extension_managed',
    );

    // Pre-save draft verification rejects bad auth cleanly and succeeds with live upstream models
    const badDraft = await owner.probeProviderDraft({
      wireApi: 'openai-responses',
      baseUrl: gateway.baseUrl,
      apiKey: 'bad-token',
    });
    assert.equal(badDraft.ok, false);
    assert.equal(badDraft.status, 401);
    const goodDraft = await owner.probeProviderDraft({
      wireApi: 'openai-responses',
      baseUrl: gateway.baseUrl,
      apiKey: 'valid-token',
    });
    assert.equal(goodDraft.ok, true);
    assert.deepEqual(goodDraft.models, ['proxy-gpt-5.4', 'proxy-claude-4.5']);

    const initialList = await owner.list();
    const codexSessionId = initialList.sessions.find((s) => s.nativeId === 'codex-native-1')!.id;
    const claudeSessionId = initialList.sessions.find((s) => s.nativeId === 'claude-native-1')!.id;

    // 2. SDK provider upsert + list + probe
    const addedAnthropic = await owner.upsertProvider({
      id: 'anthropic-proxy',
      label: 'Anthropic 代理网关',
      wireApi: 'anthropic-messages',
      baseUrl: gateway.baseUrl,
      defaultModel: 'proxy-claude-4.5',
      models: ['proxy-claude-4.5'],
      apiKey: 'anthropic-secret-token',
    });
    assert.equal(addedAnthropic.hasCredentials, true);
    assert.equal('apiKey' in addedAnthropic, false);
    const probeRes = await owner.probeProvider('anthropic-proxy');
    assert.equal(probeRes.ok, true);

    // 3. In-place send with different provider MUST be rejected with 409 fork_required
    await expectClientError(
      owner.send(codexSessionId, '原地切通道应被拦截', randomUUID(), {
        settings: { provider: 'anthropic-proxy' },
      }),
      409,
      'fork_required',
    );

    // 4. Prompt-required runtime (Claude) rejects empty fork with 400 fork_prompt_required
    await expectClientError(
      owner.fork(claudeSessionId, randomUUID(), {
        settings: { provider: 'anthropic-proxy' },
      }),
      400,
      'fork_prompt_required',
    );

    // 5. CLI provider add/list/test + CLI fork (with idempotency check)
    const cliEnv = {
      ...process.env,
      PIER_PORT: port,
      PIER_STATE_DIR: stateDir,
    };
    const { stdout: cliAddOut } = await execFile(
      process.execPath,
      [
        cliEntry,
        'provider',
        'add',
        'cli-gateway',
        '--label',
        'CLI Gateway',
        '--wire-api',
        'openai-responses',
        '--base-url',
        gateway.baseUrl,
        '--model',
        'proxy-gpt-5.4',
        '--api-key',
        'cli-secret-123',
        '--verify',
      ],
      { env: cliEnv },
    );
    const cliAdded = JSON.parse(cliAddOut);
    assert.equal(cliAdded.id, 'cli-gateway');
    assert.equal(cliAdded.source, 'custom');
    assert.equal(cliAdded.hasCredentials, true);
    assert.equal('apiKey' in cliAdded, false);

    const { stdout: cliModelsOut } = await execFile(
      process.execPath,
      [cliEntry, 'provider', 'models', 'cli-gateway', '--refresh'],
      { env: cliEnv },
    );
    assert.deepEqual(
      JSON.parse(cliModelsOut).models.map((m: { id: string }) => m.id),
      ['proxy-gpt-5.4', 'proxy-claude-4.5'],
    );

    const createModelsProxy = await owner.createModels('codex', projectDir, {
      provider: 'cli-gateway',
    });
    assert.deepEqual(
      createModelsProxy.models.map((m) => m.id),
      ['proxy-gpt-5.4', 'proxy-claude-4.5'],
    );

    const { stdout: cliTestOut } = await execFile(
      process.execPath,
      [cliEntry, 'provider', 'test', 'cli-gateway'],
      { env: cliEnv },
    );
    assert.equal(JSON.parse(cliTestOut).ok, true);

    const forkReqId = randomUUID();
    const { stdout: cliForkOut } = await execFile(
      process.execPath,
      [cliEntry, 'fork', codexSessionId, '--provider', 'cli-gateway', '--request-id', forkReqId],
      { env: cliEnv },
    );
    const cliForkReceipt = JSON.parse(cliForkOut);
    assert.ok(cliForkReceipt.sessionId && cliForkReceipt.sessionId !== codexSessionId);

    // Idempotent retry returns exact same receipt; reusing requestId on another source session -> 409
    const retryReceipt = await owner.fork(codexSessionId, forkReqId, {
      settings: { provider: 'cli-gateway' },
    });
    assert.equal(retryReceipt.sessionId, cliForkReceipt.sessionId);
    await expectClientError(
      owner.fork(claudeSessionId, forkReqId, {
        text: 'conflict',
        settings: { provider: 'anthropic-proxy' },
      }),
      409,
      'request_conflict',
    );

    // Forked session carries provider metadata; original stays untouched (native)
    const forkedDetail = await owner.read(cliForkReceipt.sessionId);
    assert.equal(forkedDetail.provider, 'cli-gateway');
    assert.equal(forkedDetail.session.provider, 'cli-gateway');
    const originalDetail = await owner.read(codexSessionId);
    assert.equal(originalDetail.provider, undefined);
    assert.equal(originalDetail.canFork, true);

    // 6. Single-session share guest CANNOT access /api/providers or /fork, and sees sanitized detail
    const share = await owner.createSessionShare(cliForkReceipt.sessionId, {
      password: 'share-pass-999',
      mode: 'reply',
    });
    const guestLogin = await new PierClient({ baseUrl }).loginShare(share.id, 'share-pass-999');
    const guest = new PierClient({ baseUrl, token: guestLogin.token });
    const guestDetail = await guest.read(cliForkReceipt.sessionId);
    assert.equal(guestDetail.provider, undefined);
    assert.equal(guestDetail.session.provider, undefined);
    assert.equal(guestDetail.canFork, false);
    await expectClientError(guest.providers(), 403, 'share_scope_denied');
    await expectClientError(
      guest.fork(cliForkReceipt.sessionId, randomUUID(), { settings: { provider: 'native' } }),
      403,
      'share_scope_denied',
    );

    // 7. Playwright Browser E2E: configure Local Gateway -> switch provider on existing Codex & Claude sessions with Fork confirmation
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const invite = journal.issueAccessLink();
      await page.goto(`${baseUrl}/#invite=${invite}`);

      // Open ProvidersDialog: extension gateway is visible, invalid draft is blocked before saving, valid draft verifies & fetches upstream models!
      await page.getByTestId('nav-providers-btn').click();
      await page.getByTestId('providers-dialog').waitFor();
      await page.getByTestId('provider-item-ext-responses-gw').waitFor();

      await page.getByTestId('provider-label-input').fill('Local Gateway');
      await page.getByTestId('provider-wire-select').click();
      await page.locator('[role="option"][data-value="openai-responses"]').click();
      await page.getByTestId('provider-baseurl-input').fill(gateway.baseUrl);
      await page.getByRole('radio', { name: '本机密钥（0600）' }).click();
      await page.getByTestId('provider-apikey-input').fill('bad-token');

      // Submitting with invalid credentials blocks save and offers explicit force-save override
      await page.getByTestId('provider-save-btn').click();
      await page.getByTestId('provider-force-save-btn').waitFor();
      assert.match(
        (await page.getByTestId('provider-verify-result').textContent()) ?? '',
        /验证失败/,
      );

      // Fix credentials -> verify -> dynamically populates upstream models dropdown -> save
      await page.getByTestId('provider-apikey-input').fill('valid-token');
      await page.getByTestId('provider-verify-btn').click();
      await page.getByTestId('provider-default-model-select').waitFor();
      assert.match(
        (await page.getByTestId('provider-verify-result').textContent()) ?? '',
        /验证通过.*上游发现 2 个模型/,
      );
      await page.getByTestId('provider-default-model-select').click();
      await page.locator('[role="option"][data-value="proxy-gpt-5.4"]').click();
      await page.getByTestId('provider-save-btn').click();
      await page.getByTestId('provider-item-local-gateway').waitFor();
      await page.getByTestId('providers-dialog').getByRole('button', { name: '关闭' }).click();

      // Open original native Codex session and switch to Local Gateway via unified ExecutionPanel
      await page.goto(`${baseUrl}/#session=${encodeURIComponent(codexSessionId)}`);
      await page.getByTestId('composer-exec-trigger').waitFor();
      await page.getByTestId('composer-exec-trigger').click();
      await page.getByTestId('provider-option-local-gateway').click();
      const forkDialog = page.getByTestId('fork-provider-dialog');
      await forkDialog.waitFor();
      await forkDialog
        .getByTestId('fork-model-picker')
        .getByRole('button', { name: '模型与思考深度' })
        .click();
      await page.getByRole('button', { name: 'Proxy GPT 5.4' }).click();
      assert.match((await forkDialog.textContent()) ?? '', /原生（默认）/);
      assert.match((await forkDialog.textContent()) ?? '', /Local Gateway/);
      await page.getByTestId('fork-confirm-btn').click();

      // Automatically navigated to newly forked session showing Local Gateway in session details
      await page.waitForFunction(
        (origId) => !location.hash.includes(encodeURIComponent(origId)),
        codexSessionId,
      );
      await openSessionMenu(page);
      await page.getByTestId('thread-provider-badge').waitFor();
      assert.equal(await page.getByTestId('thread-provider-badge').textContent(), 'Local Gateway');

      // Verify Runtime quick-switch from unified ExecutionPanel opens Home Composer pre-selected on Claude Code
      await page.getByTestId('composer-exec-trigger').click();
      await page.getByTestId('exec-runtime-claude').click();
      const homeComposer = page.getByTestId('home-composer');
      await homeComposer.waitFor();
      assert.match(
        await homeComposer.getByTestId('new-session-exec-trigger').innerText(),
        /Claude Code/,
      );

      // Open original native Claude session (forkRequiresPrompt: true) -> arm Composer banner -> send
      await page.goto(`${baseUrl}/#session=${encodeURIComponent(claudeSessionId)}`);
      await page.getByTestId('composer-exec-trigger').waitFor();
      await page.getByTestId('composer-exec-trigger').click();
      await page.getByTestId('provider-option-anthropic-proxy').click();
      await page.getByTestId('fork-provider-dialog').waitFor();
      await page.getByTestId('fork-arm-btn').click();
      await page.getByTestId('fork-armed-banner').waitFor();
      await page.getByTestId('reply-input').fill('请在新代理通道继续评审状态机');
      await page.getByTestId('send').click();

      await page.waitForFunction(
        (origId) => !location.hash.includes(encodeURIComponent(origId)),
        claudeSessionId,
      );
      await openSessionMenu(page);
      await page.getByTestId('thread-provider-badge').waitFor();
      assert.equal(
        await page.getByTestId('thread-provider-badge').textContent(),
        'Anthropic 代理网关',
      );
      assert.ok(
        fixture.forkCalls.some(
          (call) =>
            call.agent === 'claude' &&
            call.provider === 'anthropic-proxy' &&
            call.text === '请在新代理通道继续评审状态机',
        ),
      );
    } finally {
      await browser.close();
    }

    // 8. CLI provider remove cleans up
    await execFile(process.execPath, [cliEntry, 'provider', 'remove', 'cli-gateway'], {
      env: cliEnv,
    });
    const remaining = await owner.providers();
    assert.equal(
      remaining.some((p) => p.id === 'cli-gateway'),
      false,
    );
  } finally {
    await app.close();
    await gateway.close();
    await rm(stateDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  }
});

test('Agent-First CLI parity, pluggable CLI extensions, and full MCP toolset', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-agent-first-'));
  const projectDir = await mkdtemp(join(tmpdir(), 'pier-agent-proj-'));
  const gateway = await startMockGateway();
  const journal = new SendJournal(stateDir);
  const providers = new ProviderStore(stateDir, process.env);
  const fixture = createProviderFixture(
    projectDir,
    providers.forSource(journal.sessionProviders('codex.000000000000000000000001')),
    providers.forSource(journal.sessionProviders('claude.000000000000000000000002')),
  );
  const service = new PierService(fixture.bindings, () => true);
  const app = buildServer({ service, journal, providers });

  try {
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const port = new URL(baseUrl).port;
    const owner = new PierClient({ baseUrl, token: journal.token });
    const cliEnv = {
      ...process.env,
      PIER_PORT: port,
      PIER_STATE_DIR: stateDir,
    };
    const initialList = await owner.list();
    const codexSessionId = initialList.sessions.find((s) => s.nativeId === 'codex-native-1')!.id;

    // 1. CLI provider probe (standalone draft check, no persistence)
    const { stdout: probeOut } = await execFile(
      process.execPath,
      [
        cliEntry,
        'provider',
        'probe',
        '--wire-api',
        'openai-responses',
        '--base-url',
        gateway.baseUrl,
        '--api-key',
        'valid-token',
      ],
      { env: cliEnv },
    );
    const probeJson = JSON.parse(probeOut);
    assert.equal(probeJson.ok, true);
    assert.deepEqual(probeJson.models, ['proxy-gpt-5.4', 'proxy-claude-4.5']);

    // 2. CLI provider extension add/list/remove (validates module contract before writing manifest)
    const providerExtFile = join(stateDir, 'cli-prov-ext.mjs');
    await writeFile(
      providerExtFile,
      `export default {
        protocolVersion: 1,
        id: 'sample-ext',
        label: 'Sample Provider Extension',
        create() { return { providers: [] }; },
      };`,
    );
    const { stdout: addProvExtOut } = await execFile(
      process.execPath,
      [cliEntry, 'provider', 'extension', 'add', providerExtFile, '--options', '{"region":"lab"}'],
      { env: cliEnv },
    );
    assert.equal(JSON.parse(addProvExtOut).extensionId, 'sample-ext');
    const { stdout: listProvExtOut } = await execFile(
      process.execPath,
      [cliEntry, 'provider', 'extension', 'list'],
      { env: cliEnv },
    );
    assert.equal(JSON.parse(listProvExtOut).entries.length, 1);
    await execFile(
      process.execPath,
      [cliEntry, 'provider', 'extension', 'remove', providerExtFile],
      {
        env: cliEnv,
      },
    );
    const { stdout: listProvExtAfter } = await execFile(
      process.execPath,
      [cliEntry, 'provider', 'extension', 'list'],
      { env: cliEnv },
    );
    assert.equal(JSON.parse(listProvExtAfter).entries.length, 0);

    // 3. Pluggable CLI extension (cli-extensions.json): register, invoke custom subcommand, remove
    const cliExtFile = join(stateDir, 'custom-cli-ext.mjs');
    await writeFile(
      cliExtFile,
      `export default {
        protocolVersion: 1,
        id: 'team-tools',
        description: 'Custom team commands',
        register({ program, client, output, options }) {
          program
            .command('team-ping')
            .description('Custom plugin ping command')
            .action(async () => {
              const list = await client().providers();
              output({ plugin: 'team-tools', tag: options.tag, providerCount: list.length });
            });
        },
      };`,
    );
    const { stdout: cliExtAdd } = await execFile(
      process.execPath,
      [cliEntry, 'extension', 'add', cliExtFile, '--options', '{"tag":"alpha"}'],
      { env: cliEnv },
    );
    assert.equal(JSON.parse(cliExtAdd).extensionId, 'team-tools');
    const { stdout: customCmdOut } = await execFile(process.execPath, [cliEntry, 'team-ping'], {
      env: cliEnv,
    });
    assert.deepEqual(JSON.parse(customCmdOut), {
      plugin: 'team-tools',
      tag: 'alpha',
      providerCount: 1,
    });
    await execFile(process.execPath, [cliEntry, 'extension', 'remove', cliExtFile], {
      env: cliEnv,
    });

    // 4. CLI pier create + pier send --text (using verified proxy gateway)
    await execFile(
      process.execPath,
      [
        cliEntry,
        'provider',
        'add',
        'agent-gw',
        '--label',
        'Agent Gateway',
        '--wire-api',
        'openai-responses',
        '--base-url',
        gateway.baseUrl,
        '--api-key',
        'valid-token',
        '--verify',
      ],
      { env: cliEnv },
    );
    const { stdout: createdOut } = await execFile(
      process.execPath,
      [
        cliEntry,
        'create',
        '--agent',
        'codex',
        '--cwd',
        projectDir,
        '--provider',
        'agent-gw',
        '--model',
        'proxy-gpt-5.4',
        '--text',
        '通过 CLI 创建代理通道会话',
      ],
      { env: cliEnv },
    );
    const createdReceipt = JSON.parse(createdOut);
    assert.ok(createdReceipt.sessionId);
    const createdDetail = await owner.read(createdReceipt.sessionId);
    assert.equal(createdDetail.provider, 'agent-gw');

    const { stdout: sentOut } = await execFile(
      process.execPath,
      [cliEntry, 'send', createdReceipt.sessionId, '--text', 'CLI 直接传 --text 追问'],
      { env: cliEnv },
    );
    assert.ok(JSON.parse(sentOut).turnId);

    // 5. Stdio MCP client (read-only mode): exposes read-only provider/share tools, hides mutating tools
    const readTransport = new StdioClientTransport({
      command: process.execPath,
      args: [cliEntry, 'mcp', '--access', 'read'],
      env: cliEnv,
      stderr: 'pipe',
    });
    const readMcp = new Client({ name: 'test-read-mcp', version: '1' });
    await readMcp.connect(readTransport);
    try {
      const readTools = (await readMcp.listTools()).tools.map((t) => t.name);
      assert.ok(readTools.includes('providers_list'));
      assert.ok(readTools.includes('pier_tools_search'));
      assert.ok(readTools.includes('pier_tool_call'));
      assert.equal(readTools.includes('provider_upsert'), false);
      assert.equal(readTools.includes('session_fork'), false);
      assert.equal(readTools.includes('session_share_create'), false);

      const searchRes = await readMcp.request(
        { method: 'tools/call', params: { name: 'pier_tools_search', arguments: { limit: 50 } } },
        CallToolResultSchema,
      );
      const deferredNames = (
        (searchRes.structuredContent?.tools ?? []) as Array<{ name: string }>
      ).map((t) => t.name);
      assert.ok(deferredNames.includes('provider_models'));
      assert.ok(deferredNames.includes('session_shares_list'));
      assert.equal(deferredNames.includes('provider_upsert'), false);
      assert.equal(deferredNames.includes('session_fork'), false);
      assert.equal(deferredNames.includes('session_share_create'), false);
    } finally {
      await readMcp.close();
    }

    // 6. Stdio MCP client (read-write mode): drives providers, fork, workspace create w/ provider, and shares
    const rwTransport = new StdioClientTransport({
      command: process.execPath,
      args: [cliEntry, 'mcp', '--access', 'read-write'],
      env: cliEnv,
      stderr: 'pipe',
    });
    const rwMcp = new Client({ name: 'test-rw-mcp', version: '1' });
    await rwMcp.connect(rwTransport);
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await rwMcp.request(
          { method: 'tools/call', params: { name, arguments: args } },
          CallToolResultSchema,
        );
        return { isError: !!res.isError, data: res.structuredContent as Record<string, any> };
      };

      // provider_upsert with verify: true rejects bad key
      const badUpsert = await call('provider_upsert', {
        id: 'mcp-bad-gw',
        label: 'Bad GW',
        wireApi: 'openai-responses',
        baseUrl: gateway.baseUrl,
        apiKey: 'bad-token',
      });
      assert.equal(badUpsert.isError, true);
      assert.equal(badUpsert.data.error.code, 'provider_verification_failed');

      // provider_upsert with valid gateway succeeds & verifies upstream
      const goodUpsert = await call('provider_upsert', {
        id: 'mcp-gw',
        label: 'MCP Gateway',
        wireApi: 'openai-responses',
        baseUrl: gateway.baseUrl,
        apiKey: 'valid-token',
      });
      assert.equal(goodUpsert.isError, false);
      assert.equal(goodUpsert.data.verified, true);
      assert.equal(goodUpsert.data.provider.id, 'mcp-gw');
      assert.equal('apiKey' in goodUpsert.data.provider, false);

      // providers_list & provider_models
      const listed = await call('providers_list', { wireApi: 'openai-responses' });
      assert.equal(listed.isError, false);
      assert.ok(listed.data.providers.some((p: { id: string }) => p.id === 'mcp-gw'));

      const models = await call('provider_models', { providerId: 'mcp-gw', refresh: true });
      assert.equal(models.isError, false);
      assert.deepEqual(
        models.data.models.map((m: { id: string }) => m.id),
        ['proxy-gpt-5.4', 'proxy-claude-4.5'],
      );

      // workspace_session_create passing settings.provider + settings.model
      const devices = await call('workspace_devices', {});
      const centerId = devices.data.devices[0].id;
      const wsCreate = await call('workspace_session_create', {
        deviceId: centerId,
        agent: 'codex',
        cwd: projectDir,
        text: '通过 MCP 派发指定代理通道的子会话',
        requestId: randomUUID(),
        pierMcp: 'read-write',
        settings: { provider: 'mcp-gw', model: 'proxy-gpt-5.4' },
      });
      assert.equal(wsCreate.isError, false);
      assert.ok(wsCreate.data.sessionId);
      assert.equal((await owner.read(wsCreate.data.sessionId)).provider, 'mcp-gw');

      // session_fork via MCP
      const forked = await call('session_fork', {
        sessionId: codexSessionId,
        requestId: randomUUID(),
        settings: { provider: 'mcp-gw', model: 'proxy-gpt-5.4' },
      });
      assert.equal(forked.isError, false);
      const forkedId = forked.data.receipt.sessionId as string;
      assert.ok(forkedId && forkedId !== codexSessionId);
      assert.equal((await owner.read(forkedId)).provider, 'mcp-gw');

      // session_share_create -> session_shares_list -> session_share_revoke via MCP
      const createdShare = await call('session_share_create', {
        sessionId: forkedId,
        mode: 'read-only',
        ttlHours: 24,
        origin: 'https://pier.example',
      });
      assert.equal(createdShare.isError, false);
      assert.ok(
        typeof createdShare.data.password === 'string' && createdShare.data.password.length >= 12,
      );
      assert.match(createdShare.data.url, /^https:\/\/pier\.example\/#share=/);

      const sharesList = await call('session_shares_list', { sessionId: forkedId });
      assert.equal(sharesList.isError, false);
      assert.equal(sharesList.data.shares.length, 1);

      const revoked = await call('session_share_revoke', {
        sessionId: forkedId,
        shareId: createdShare.data.share.id,
      });
      assert.equal(revoked.isError, false);
      assert.equal(revoked.data.ok, true);

      // provider_remove via MCP
      const removed = await call('provider_remove', { providerId: 'mcp-gw' });
      assert.equal(removed.isError, false);
      assert.equal(removed.data.ok, true);
    } finally {
      await rwMcp.close();
    }
  } finally {
    await app.close();
    await gateway.close();
    await rm(stateDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  }
});

test('ProviderStore persists per-wireApi defaults in 0600 provider-defaults.json without altering providers.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-provider-defaults-store-'));
  const gateway = await startMockGateway();
  try {
    const store = new ProviderStore(dir, {});
    store.registerExtension('sample-ext', {
      providers: [
        {
          id: 'ext-codex-gw',
          label: 'Ext Codex GW',
          wireApi: 'openai-responses',
          baseUrl: gateway.baseUrl,
        },
      ],
    });
    store.upsert({
      id: 'custom-codex',
      label: 'Custom Codex',
      wireApi: 'openai-responses',
      baseUrl: gateway.baseUrl,
    });
    store.upsert({
      id: 'custom-claude',
      label: 'Custom Claude',
      wireApi: 'anthropic-messages',
      baseUrl: gateway.baseUrl.replace(/\/v1$/, ''),
    });

    // providers.json stays a plain JSON array for 100% backward compatibility
    const rawProviders = JSON.parse(await readFile(store.file, 'utf8'));
    assert.equal(Array.isArray(rawProviders), true);
    assert.deepEqual(store.getDefaults(), {});

    // Set default for custom provider and extension provider
    assert.deepEqual(store.setDefault('custom-codex'), { 'openai-responses': 'custom-codex' });
    assert.equal((await stat(store.defaultsFile)).mode & 0o777, 0o600);
    assert.deepEqual(store.setDefault('custom-claude'), {
      'openai-responses': 'custom-codex',
      'anthropic-messages': 'custom-claude',
    });
    assert.equal(store.get('custom-codex')?.isDefault, true);
    assert.equal(store.get('ext-codex-gw')?.isDefault, false);
    assert.equal(store.get('native')?.isDefault, undefined);

    // Extension provider can also be promoted to default
    assert.deepEqual(store.setDefault('ext-codex-gw'), {
      'openai-responses': 'ext-codex-gw',
      'anthropic-messages': 'custom-claude',
    });
    const profiles = store.list();
    assert.equal(profiles.find((p) => p.id === 'ext-codex-gw')?.isDefault, true);
    assert.equal(profiles.find((p) => p.id === 'custom-codex')?.isDefault, false);
    assert.equal(profiles.find((p) => p.id === 'custom-claude')?.isDefault, true);

    // Wire-API mismatch is rejected with 409
    assert.throws(
      () => store.setDefaultForWireApi('anthropic-messages', 'custom-codex'),
      (err: unknown) =>
        err instanceof PierError && err.code === 'provider_wire_mismatch' && err.status === 409,
    );

    // defaultForWireApis respects declared order
    assert.equal(
      store.defaultForWireApis(['openai-chat', 'anthropic-messages', 'openai-responses']),
      'custom-claude',
    );
    assert.equal(store.defaultForWireApis(['openai-responses']), 'ext-codex-gw');
    assert.equal(store.defaultForWireApis(['openai-chat']), undefined);

    // Persists across reload; stale extension entry filtered when extension isn't registered
    const reloaded = new ProviderStore(dir, {});
    assert.deepEqual(reloaded.getDefaults(), { 'anthropic-messages': 'custom-claude' });

    // Removing a provider automatically cleans up provider-defaults.json
    assert.equal(store.remove('custom-claude'), true);
    assert.deepEqual(store.getDefaults(), { 'openai-responses': 'ext-codex-gw' });
    const rawDefaultsAfterRemove = JSON.parse(await readFile(store.defaultsFile, 'utf8'));
    assert.equal('anthropic-messages' in rawDefaultsAfterRemove, false);

    // Changing wireApi on upsert prunes stale default mapping
    store.setDefault('custom-codex');
    assert.equal(store.getDefaults()['openai-responses'], 'custom-codex');
    store.upsert({
      id: 'custom-codex',
      label: 'Custom Codex Switched',
      wireApi: 'anthropic-messages',
      baseUrl: gateway.baseUrl.replace(/\/v1$/, ''),
    });
    assert.deepEqual(store.getDefaults(), {});

    // Clearing with 'native' or null restores native cleanly
    store.setDefault('custom-codex');
    assert.deepEqual(store.setDefaultForWireApi('anthropic-messages', 'native'), {});
    store.setDefault('custom-codex');
    assert.deepEqual(store.setDefaultForWireApi('anthropic-messages', null), {});
  } finally {
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Default provider per wireApi E2E: auto-default on create, native override, zero hijacking, remote node, CLI, MCP, and Playwright 1440px+390px light/dark UI', async () => {
  const hubDir = await mkdtemp(join(tmpdir(), 'pier-default-hub-'));
  const nodeDir = await mkdtemp(join(tmpdir(), 'pier-default-node-'));
  const projectDir = await mkdtemp(join(tmpdir(), 'pier-default-proj-'));
  const gateway = await startMockGateway();
  const rootGatewayUrl = gateway.baseUrl.replace(/\/v1$/, '');

  const hubJournal = new SendJournal(hubDir);
  const hubProviders = new ProviderStore(hubDir, process.env);
  const hubDevices = new DevicesStore(hubDir, 'Hub Machine');
  const hub = new DeviceHub(hubDevices);
  const hubFixture = createProviderFixture(
    projectDir,
    hubProviders.forSource(hubJournal.sessionProviders('codex.000000000000000000000001')),
    hubProviders.forSource(hubJournal.sessionProviders('claude.000000000000000000000002')),
  );
  const hubService = new FederatedService(hubFixture.bindings, () => true, hub, hubJournal);
  const hubNode = new DeviceNode(hubDevices, hubService, hubJournal, hubProviders);
  const hubApp = buildServer({
    service: hubService,
    journal: hubJournal,
    providers: hubProviders,
    hub,
    node: hubNode,
    webRoot,
  });

  const nodeJournal = new SendJournal(nodeDir);
  const nodeProviders = new ProviderStore(nodeDir, process.env);
  const nodeDevices = new DevicesStore(nodeDir, 'Remote Devbox');
  const nodeHub = new DeviceHub(nodeDevices);
  const nodeFixture = createProviderFixture(
    projectDir,
    nodeProviders.forSource(nodeJournal.sessionProviders('codex.000000000000000000000001')),
    nodeProviders.forSource(nodeJournal.sessionProviders('claude.000000000000000000000002')),
  );
  const nodeService = new FederatedService(nodeFixture.bindings, () => true, nodeHub, nodeJournal);
  const remoteNode = new DeviceNode(nodeDevices, nodeService, nodeJournal, nodeProviders);
  const nodeApp = buildServer({
    service: nodeService,
    journal: nodeJournal,
    providers: nodeProviders,
    hub: nodeHub,
    node: remoteNode,
    webRoot,
  });

  try {
    // Register an extension provider on Hub so UI star toggle on extension provider is also verified
    hubProviders.registerExtension('ext-pack', {
      providers: [
        {
          id: 'ext-responses-gw',
          label: '扩展默认候选网关',
          wireApi: 'openai-responses',
          baseUrl: gateway.baseUrl,
          resolveCredentials: async () => ({ apiKey: 'ext-token' }),
          listModels: async () => [{ id: 'ext-gpt-5', name: 'Ext GPT 5' }],
        },
      ],
    });

    const hubUrl = await hubApp.listen({ host: '127.0.0.1', port: 0 });
    const nodeUrl = await nodeApp.listen({ host: '127.0.0.1', port: 0 });
    await hubNode.start();
    await remoteNode.start();

    const hubPort = new URL(hubUrl).port;
    const owner = new PierClient({ baseUrl: hubUrl, token: hubJournal.token });
    const remoteOwner = new PierClient({ baseUrl: nodeUrl, token: nodeJournal.token });

    // Pair remote DeviceNode with Hub
    const inviteRes = await owner.deviceInvitation(hubUrl);
    await remoteOwner.joinDevice(inviteRes.link);
    for (let i = 0; i < 60 && !hub.online(nodeDevices.id); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(hub.online(nodeDevices.id), true);

    // Seed remote provider and configure remote default via Hub ?deviceId=...
    await remoteOwner.upsertProvider({
      id: 'remote-codex-gw',
      label: 'Remote Codex GW',
      wireApi: 'openai-responses',
      baseUrl: gateway.baseUrl,
      apiKey: 'valid-token',
    });
    const remoteSet = await owner.setProviderDefault('openai-responses', 'remote-codex-gw', {
      deviceId: nodeDevices.id,
    });
    assert.deepEqual(remoteSet.defaults, { 'openai-responses': 'remote-codex-gw' });
    assert.deepEqual((await owner.providerDefaults({ deviceId: nodeDevices.id })).defaults, {
      'openai-responses': 'remote-codex-gw',
    });

    // Remote create omitting provider -> auto-uses remote default gateway
    const remoteDefaultReceipt = await owner.createWorkspaceSession({
      deviceId: nodeDevices.id,
      agent: 'codex',
      cwd: projectDir,
      text: '远端新建会话自动命中默认通道',
      requestId: randomUUID(),
    });
    assert.ok(remoteDefaultReceipt.sessionId);
    assert.equal((await owner.read(remoteDefaultReceipt.sessionId)).provider, 'remote-codex-gw');

    // Remote create explicitly passing provider: 'native' -> stays native!
    const remoteNativeReceipt = await owner.createWorkspaceSession({
      deviceId: nodeDevices.id,
      agent: 'codex',
      cwd: projectDir,
      text: '远端新建会话显式走原生',
      requestId: randomUUID(),
      settings: { provider: 'native' },
    });
    assert.ok(remoteNativeReceipt.sessionId);
    assert.equal((await owner.read(remoteNativeReceipt.sessionId)).provider, undefined);

    // Local CLI: add + default + clear + verify defaults
    const cliEnv = { ...process.env, PIER_PORT: hubPort, PIER_STATE_DIR: hubDir };
    await execFile(
      process.execPath,
      [
        cliEntry,
        'provider',
        'add',
        'cli-default-codex',
        '--label',
        'CLI Default Codex',
        '--wire-api',
        'openai-responses',
        '--base-url',
        gateway.baseUrl,
        '--api-key',
        'valid-token',
        '--default',
      ],
      { env: cliEnv },
    );
    const { stdout: defJson1 } = await execFile(
      process.execPath,
      [cliEntry, 'provider', 'default', '--json'],
      { env: cliEnv },
    );
    assert.deepEqual(JSON.parse(defJson1).defaults, { 'openai-responses': 'cli-default-codex' });

    const { stdout: defHuman } = await execFile(
      process.execPath,
      [cliEntry, 'provider', 'default'],
      {
        env: cliEnv,
      },
    );
    assert.match(defHuman, /openai-responses: cli-default-codex/);
    assert.match(defHuman, /anthropic-messages: native/);

    // Local POST /api/sessions omitting provider -> auto-uses cli-default-codex
    const localAutoReceipt = await owner.create(
      'codex',
      projectDir,
      '本机新建省略 provider 应走默认代理',
      randomUUID(),
    );
    assert.ok(localAutoReceipt.sessionId);
    assert.equal((await owner.read(localAutoReceipt.sessionId)).provider, 'cli-default-codex');

    // Local POST /api/sessions explicitly passing provider: 'native' -> forces native
    const localExplicitNative = await owner.create(
      'codex',
      projectDir,
      '本机新建显式 native 绝不被默认代理覆盖',
      randomUUID(),
      { settings: { provider: 'native' } },
    );
    assert.ok(localExplicitNative.sessionId);
    assert.equal((await owner.read(localExplicitNative.sessionId)).provider, undefined);

    // Existing native session follow-up message MUST NOT be hijacked to default proxy!
    const existingList = await owner.list();
    const existingNativeCodex = existingList.sessions.find(
      (s) => !s.device && s.nativeId === 'codex-native-1',
    )!;
    assert.equal(existingNativeCodex.provider, undefined);
    await owner.send(existingNativeCodex.id, '续聊已有原生会话，绝不能改道默认代理', randomUUID());
    const afterNativeSend = await owner.read(existingNativeCodex.id);
    assert.equal(afterNativeSend.provider, undefined);
    assert.equal(afterNativeSend.session.provider, undefined);

    // Share guest cannot read or mutate /api/providers/defaults
    const share = await owner.createSessionShare(localAutoReceipt.sessionId, {
      password: 'share-pass-defaults',
      mode: 'reply',
    });
    const guestLogin = await new PierClient({ baseUrl: hubUrl }).loginShare(
      share.id,
      'share-pass-defaults',
    );
    const guest = new PierClient({ baseUrl: hubUrl, token: guestLogin.token });
    await expectClientError(guest.providerDefaults(), 403, 'share_scope_denied');
    await expectClientError(
      guest.setProviderDefault('openai-responses', null),
      403,
      'share_scope_denied',
    );

    // CLI provider default <providerId> and --clear
    const { stdout: setExtOut } = await execFile(
      process.execPath,
      [cliEntry, 'provider', 'default', 'ext-responses-gw', '--json'],
      { env: cliEnv },
    );
    assert.deepEqual(JSON.parse(setExtOut).defaults, { 'openai-responses': 'ext-responses-gw' });
    const { stdout: clearWireOut } = await execFile(
      process.execPath,
      [cliEntry, 'provider', 'default', '--clear', 'openai-responses', '--json'],
      { env: cliEnv },
    );
    assert.deepEqual(JSON.parse(clearWireOut).defaults, {});

    // MCP providers_list includes isDefault + defaults, and provider_upsert supports setDefault
    const rwTransport = new StdioClientTransport({
      command: process.execPath,
      args: [cliEntry, 'mcp', '--access', 'read-write'],
      env: cliEnv,
      stderr: 'pipe',
    });
    const rwMcp = new Client({ name: 'test-default-mcp', version: '1' });
    await rwMcp.connect(rwTransport);
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await rwMcp.request(
          { method: 'tools/call', params: { name, arguments: args } },
          CallToolResultSchema,
        );
        return { isError: !!res.isError, data: res.structuredContent as Record<string, any> };
      };
      const up = await call('provider_upsert', {
        id: 'mcp-default-gw',
        label: 'MCP Default GW',
        wireApi: 'openai-responses',
        baseUrl: gateway.baseUrl,
        apiKey: 'valid-token',
        setDefault: true,
      });
      assert.equal(up.isError, false);
      assert.equal(up.data.provider.isDefault, true);
      assert.deepEqual(up.data.defaults, { 'openai-responses': 'mcp-default-gw' });

      const listed = await call('providers_list', {});
      assert.equal(listed.isError, false);
      assert.deepEqual(listed.data.defaults, { 'openai-responses': 'mcp-default-gw' });
      assert.equal(
        listed.data.providers.find((p: { id: string }) => p.id === 'mcp-default-gw')?.isDefault,
        true,
      );

      const unset = await call('provider_upsert', {
        id: 'mcp-default-gw',
        label: 'MCP Default GW',
        wireApi: 'openai-responses',
        baseUrl: gateway.baseUrl,
        apiKey: 'valid-token',
        setDefault: false,
      });
      assert.equal(unset.isError, false);
      assert.equal(unset.data.provider.isDefault, false);
      assert.deepEqual(unset.data.defaults, {});
    } finally {
      await rwMcp.close();
    }

    // Playwright Real Browser E2E: Desktop 1440px + Mobile 390px, Light & Dark themes
    const screenshotDir = process.env.PIER_VERIFY_SCREENSHOT_DIR;
    const browser = await chromium.launch();
    try {
      const assertNoHorizontalOverflow = async (page: import('playwright').Page, label: string) => {
        const metrics = await page.evaluate(() => ({
          docScrollW: document.documentElement.scrollWidth,
          docClientW: document.documentElement.clientWidth,
        }));
        assert.ok(
          metrics.docScrollW <= metrics.docClientW + 1,
          `${label}: horizontal overflow ${metrics.docScrollW} > ${metrics.docClientW}`,
        );
      };
      const maybeShot = async (page: import('playwright').Page, name: string) => {
        if (screenshotDir) {
          await page.screenshot({ path: join(screenshotDir, name) });
        }
      };

      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      const failedApiResponses: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('response', (res) => {
        const pathname = new URL(res.url()).pathname;
        if (
          res.status() >= 400 &&
          pathname.startsWith('/api/') &&
          pathname !== '/api/access/local'
        ) {
          failedApiResponses.push(`${res.status()} ${res.url()}`);
        }
      });

      const invite = hubJournal.issueAccessLink();
      await page.goto(`${hubUrl}/#invite=${invite}`);
      await page.getByTestId('nav-providers-btn').waitFor();

      // 1. Open ProvidersDialog -> star toggle on extension provider -> verify persistence -> unset
      await page.getByTestId('nav-providers-btn').click();
      await page.getByTestId('providers-dialog').waitFor();
      const extStarBtn = page.getByTestId('provider-default-btn-ext-responses-gw');
      await extStarBtn.click();
      await page.getByTestId('provider-default-badge-ext-responses-gw').waitFor();
      assert.equal(await extStarBtn.getAttribute('aria-pressed'), 'true');
      assert.deepEqual((await owner.providerDefaults()).defaults, {
        'openai-responses': 'ext-responses-gw',
      });
      await extStarBtn.click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="provider-default-btn-ext-responses-gw"]')
            ?.getAttribute('aria-pressed') === 'false',
      );
      assert.deepEqual((await owner.providerDefaults()).defaults, {});

      // 2. Switch to Dual-Protocol Quick Add -> verify 4 open-source templates -> probe -> create both as default
      await page.getByTestId('provider-mode-dual').click();
      await page.getByTestId('provider-dual-panel').waitFor();
      await page.getByTestId('dual-template-cliproxyapi').click();
      assert.equal(
        await page.getByTestId('dual-baseurl-input').inputValue(),
        'http://127.0.0.1:8317',
      );
      await page.getByTestId('dual-template-litellm').click();
      assert.equal(
        await page.getByTestId('dual-baseurl-input').inputValue(),
        'http://127.0.0.1:4000',
      );
      await page.getByTestId('dual-template-custom').click();
      assert.equal(await page.getByTestId('dual-baseurl-input').inputValue(), '');
      await page.getByTestId('dual-template-magpie').click();
      assert.equal(
        await page.getByTestId('dual-baseurl-input').inputValue(),
        'http://127.0.0.1:3425',
      );

      // Point Magpie preset at live mock gateway root URL (without /v1) to verify auto-/v1 normalization
      await page.getByTestId('dual-baseurl-input').fill(rootGatewayUrl);
      await page.getByTestId('dual-apikey-input').fill('valid-token');
      await page.getByTestId('dual-probe-btn').click();
      await page.getByTestId('dual-probe-codex').waitFor();
      await page.getByTestId('dual-probe-claude').waitFor();
      assert.match((await page.getByTestId('dual-probe-codex').textContent()) ?? '', /正常/);
      assert.match((await page.getByTestId('dual-probe-claude').textContent()) ?? '', /正常/);

      // The set-default checkbox is opt-in and starts unchecked.
      const dualDefaultCheckbox = page.getByTestId('dual-set-default-checkbox');
      assert.equal(await dualDefaultCheckbox.isChecked(), false);

      // Saving without checking must create the profiles but leave defaults untouched.
      await page.getByTestId('dual-save-btn').click();
      await page.getByTestId('provider-item-magpie-codex').waitFor();
      await page.getByTestId('provider-item-magpie-claude').waitFor();
      await page.waitForTimeout(200);
      assert.equal(await page.getByTestId('provider-default-badge-magpie-codex').count(), 0);
      assert.equal(await page.getByTestId('provider-default-badge-magpie-claude').count(), 0);
      const afterPlainSave = await owner.providerDefaults();
      assert.deepEqual(afterPlainSave.defaults, {});
      const plainProfiles = await owner.providers();
      const plainCodex = plainProfiles.find((p) => p.id === 'magpie-codex');
      const plainClaude = plainProfiles.find((p) => p.id === 'magpie-claude');
      assert.equal(plainCodex?.isDefault, false);
      assert.equal(plainClaude?.isDefault, false);

      // Explicitly checking and saving again sets both gateways as defaults.
      await dualDefaultCheckbox.check();
      assert.equal(await dualDefaultCheckbox.isChecked(), true);
      await page.getByTestId('dual-save-btn').click();
      await page.getByTestId('provider-default-badge-magpie-codex').waitFor();
      await page.getByTestId('provider-default-badge-magpie-claude').waitFor();

      // Verify normalized URLs & persisted defaults via API
      const afterDualProfiles = await owner.providers();
      const magpieCodex = afterDualProfiles.find((p) => p.id === 'magpie-codex');
      const magpieClaude = afterDualProfiles.find((p) => p.id === 'magpie-claude');
      assert.equal(magpieCodex?.baseUrl, `${rootGatewayUrl}/v1`);
      assert.equal(magpieCodex?.wireApi, 'openai-responses');
      assert.equal(magpieCodex?.isDefault, true);
      assert.equal(magpieClaude?.baseUrl, rootGatewayUrl);
      assert.equal(magpieClaude?.wireApi, 'anthropic-messages');
      assert.equal(magpieClaude?.isDefault, true);

      // Desktop 1440px Light + Dark visual checks on ProvidersDialog (Dual form + Starred Default Cards)
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
      await assertNoHorizontalOverflow(page, 'desktop-1440-light-providers');
      await maybeShot(page, '01-desktop-1440-light-providers-dual.png');
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
      await assertNoHorizontalOverflow(page, 'desktop-1440-dark-providers');
      await maybeShot(page, '02-desktop-1440-dark-providers-dual.png');
      // Scroll dialog to inspect starred default gateway cards in dark + light
      await page.getByTestId('provider-item-magpie-claude').scrollIntoViewIfNeeded();
      await maybeShot(page, '02b-desktop-1440-dark-providers-cards.png');
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
      await maybeShot(page, '01b-desktop-1440-light-providers-cards.png');

      // Mobile 390px Light + Dark visual checks on ProvidersDialog
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => {
        document.documentElement.setAttribute('data-theme', 'light');
        document.querySelector('[data-testid="providers-dialog"]')?.scrollTo(0, 0);
      });
      await assertNoHorizontalOverflow(page, 'mobile-390-light-providers');
      await maybeShot(page, '03-mobile-390-light-providers-dual.png');
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
      await assertNoHorizontalOverflow(page, 'mobile-390-dark-providers');
      await maybeShot(page, '04-mobile-390-dark-providers-dual.png');
      await page.getByTestId('provider-item-magpie-codex').scrollIntoViewIfNeeded();
      await maybeShot(page, '04b-mobile-390-dark-providers-cards.png');

      // Close ProvidersDialog and switch back to Desktop 1440px
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
      await page.getByTestId('providers-dialog').getByRole('button', { name: '关闭' }).click();

      // 3. Home Composer -> auto-preselects magpie-codex (Codex) -> switch to Claude -> auto-preselects magpie-claude
      await page.getByTestId('sidebar-new-chat').click();
      const homeComposer = page.getByTestId('home-composer');
      await homeComposer.waitFor();
      await page.waitForFunction(() => {
        const text =
          document.querySelector('[data-testid="new-session-exec-trigger"]')?.textContent ?? '';
        return text.includes('Magpie · Codex') || text.includes('Magpie · Claude');
      });

      await homeComposer.getByTestId('new-session-exec-trigger').click();
      await page.getByTestId('exec-runtime-codex').click();
      await page.getByTestId('exec-provider-default-magpie-codex').waitFor();
      assert.equal(
        await page.getByTestId('provider-option-magpie-codex').getAttribute('aria-checked'),
        'true',
      );
      await page.getByRole('button', { name: 'Proxy GPT 5.4' }).waitFor();
      await maybeShot(page, '05-desktop-1440-light-newsession-default.png');

      // Switch runtime to Claude -> auto-preselects magpie-claude without manual provider touch
      await page.getByTestId('exec-runtime-claude').click();
      await page.getByTestId('exec-provider-default-magpie-claude').waitFor();
      assert.equal(
        await page.getByTestId('provider-option-magpie-claude').getAttribute('aria-checked'),
        'true',
      );
      await page.getByRole('button', { name: 'Proxy Claude 4.5' }).waitFor();
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
      await page.waitForTimeout(250);
      await maybeShot(page, '06-desktop-1440-dark-newsession-claude-default.png');

      // Mobile 390px Dark check on Home Composer (the mobile root is the list; enter the compose layer by URL
      // so the desktop form state above stays mounted).
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => {
        location.hash = 'compose=1';
      });
      await page.locator('.app-frame[data-mobile-layer="compose"]').waitFor();
      await page.waitForTimeout(150);
      await assertNoHorizontalOverflow(page, 'mobile-390-dark-newsession');
      await maybeShot(page, '07-mobile-390-dark-newsession-default.png');
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));

      // Close execution panel and create Claude session using auto-selected default magpie-claude
      await page.getByRole('button', { name: '完成配置' }).click();
      await homeComposer.getByTestId('home-env-summary').click();
      const envPanel1 = homeComposer.getByTestId('home-env-panel');
      await envPanel1.waitFor({ state: 'visible' });
      const dirInput = envPanel1.locator('input[aria-label="本机工作目录"]');
      await dirInput.fill(projectDir);
      await dirInput.press('Escape');
      await envPanel1.getByRole('button', { name: '关闭', exact: true }).click();
      await envPanel1.waitFor({ state: 'hidden' });
      await homeComposer.getByLabel('首条消息').fill('UI 默认双协议网关新建 Claude 会话验证');
      await homeComposer.getByRole('button', { name: '创建并发送' }).click();
      await openSessionMenu(page);
      await page.getByTestId('thread-provider-badge').waitFor();
      assert.equal(
        await page.getByTestId('thread-provider-badge').textContent(),
        'Magpie · Claude',
      );

      // Return to Home Composer again -> explicitly switch back to Native -> submit -> verify created session is Native!
      await page.getByTestId('sidebar-new-chat').click();
      await homeComposer.waitFor();
      await homeComposer.getByTestId('new-session-exec-trigger').click();
      await page.getByTestId('exec-runtime-codex').click();
      await page.getByTestId('provider-option-native').click();
      assert.equal(
        await page.getByTestId('provider-option-native').getAttribute('aria-checked'),
        'true',
      );
      await page.getByRole('button', { name: '完成配置' }).click();
      await homeComposer.getByTestId('home-env-summary').click();
      const envPanel2 = homeComposer.getByTestId('home-env-panel');
      await envPanel2.waitFor({ state: 'visible' });
      const dirInput2 = envPanel2.locator('input[aria-label="本机工作目录"]');
      await dirInput2.fill(projectDir);
      await dirInput2.press('Escape');
      await envPanel2.getByRole('button', { name: '关闭', exact: true }).click();
      await envPanel2.waitFor({ state: 'hidden' });
      await homeComposer.getByLabel('首条消息').fill('UI 手动切回原生新建 Codex 会话');
      await homeComposer.getByRole('button', { name: '创建并发送' }).click();

      // Wait for navigation to the newly created native Codex session and confirm the native channel
      await page.waitForFunction(() => location.hash.includes('codex-created-'));
      await page.getByTestId('thread-title').waitFor();
      assert.equal(
        await page.getByTestId('thread-title').textContent(),
        'UI 手动切回原生新建 Codex 会话',
      );
      await openSessionMenu(page);
      assert.equal(await page.getByTestId('thread-provider-badge').innerText(), '原生（默认）');

      assert.deepEqual(pageErrors, [], 'unexpected browser page errors');
      assert.deepEqual(failedApiResponses, [], 'unexpected failed /api/ responses');
      await context.close();
    } finally {
      await browser.close();
    }
  } finally {
    await nodeApp.close();
    await hubApp.close();
    await gateway.close();
    await rm(hubDir, { recursive: true, force: true });
    await rm(nodeDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  }
});
