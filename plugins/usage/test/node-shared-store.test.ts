import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { PierEvent } from '@ai-pier/core';
import type {
  PierNodePluginHost,
  PierPluginServerHost,
  PluginRuntimeRoot,
} from '@ai-pier/core/plugin';
import { UsageCollector } from '../src/collector.ts';
import type {
  UsageNodeDeltaResponse,
  UsageNodeStatusResponse,
  UsageRescanResult,
  UsageSummaryResponse,
} from '../src/model.ts';
import { registerUsageNode } from '../src/node.ts';
import { getLocalServerBridge, registerLocalServerBridge } from '../src/scanner.ts';
import { UsageStore } from '../src/store.ts';

function makeClaudeTranscriptLine(sessionId: string, reqId: string, ts: string): string {
  return (
    JSON.stringify({
      type: 'assistant',
      sessionId,
      cwd: '/tmp/shared-store-project',
      timestamp: ts,
      requestId: reqId,
      message: {
        id: `msg_${reqId}`,
        model: 'claude-sonnet-4-5',
        usage: { input_tokens: 150, output_tokens: 90, cache_read_input_tokens: 300 },
      },
    }) + '\n'
  );
}

function createServerHost(stateDir: string, roots: PluginRuntimeRoot[]) {
  const listeners = new Set<(event: PierEvent, meta: { cwd: string }) => void>();
  const unsupported = (name: string) => () => {
    throw new Error(`Unexpected server host call: ${name}`);
  };
  const host: PierPluginServerHost = {
    stateDir,
    options: {},
    workspace: unsupported('workspace'),
    onWorkspaceChange: unsupported('onWorkspaceChange'),
    captureSubject: unsupported('captureSubject'),
    requestAs: unsupported('requestAs'),
    watchEvents: unsupported('watchEvents'),
    registerAgentTool: unsupported('registerAgentTool'),
    registerRoutes: unsupported('registerRoutes'),
    registerWebSocket: unsupported('registerWebSocket'),
    issueStreamTicket: unsupported('issueStreamTicket'),
    consumeStreamTicket: unsupported('consumeStreamTicket'),
    async listDevices() {
      return [
        {
          id: 'hub-local',
          name: 'Local Hub',
          role: 'hub',
          local: true,
          online: true,
          plugins: [],
          capabilities: {},
        },
      ];
    },
    getWorkspaceRole: unsupported('getWorkspaceRole'),
    callDevicePlugin: unsupported('callDevicePlugin'),
    openDeviceStream: unsupported('openDeviceStream'),
    getRequestPrincipal: unsupported('getRequestPrincipal'),
    authorizeResource: unsupported('authorizeResource'),
    authorizeSession: unsupported('authorizeSession'),
    listSessionsForRequest: unsupported('listSessionsForRequest'),
    listProviders: () => [],
    listRuntimeRoots: () => [...roots],
    registerAttentionProvider: unsupported('registerAttentionProvider'),
    emitPluginEvent: unsupported('emitPluginEvent'),
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onHumanSend: unsupported('onHumanSend'),
    onHumanSendLifecycle: unsupported('onHumanSendLifecycle'),
    readOperation: unsupported('readOperation'),
    onSessionCreated: unsupported('onSessionCreated'),
    registerCreatePromptContributor: unsupported('registerCreatePromptContributor'),
    registerSendPromptContributor: unsupported('registerSendPromptContributor'),
    notifyWorkspaceChange: unsupported('notifyWorkspaceChange'),
    async listSessions() {
      return { sessions: [], issues: [] };
    },
    readSession: unsupported('readSession'),
    readSessionConfiguration: unsupported('readSessionConfiguration'),
    creationCapabilities: unsupported('creationCapabilities'),
    permissionModes: unsupported('permissionModes'),
    createSession: unsupported('createSession'),
    sendSystemMessage: unsupported('sendSystemMessage'),
    log: () => {},
  };
  return {
    host,
    emitEvent(type: PierEvent['type']) {
      const event: PierEvent = {
        cursor: 1,
        sessionId: 'claude.local.s1',
        agent: 'claude',
        observedAt: new Date().toISOString(),
        source: 'snapshot',
        type,
      };
      for (const listener of listeners) listener(event, { cwd: stateDir });
    },
  };
}

type NodeMethodHandler = Parameters<PierNodePluginHost['registerMethod']>[1];

function createNodeHost(stateDir: string, config: Record<string, unknown> = {}) {
  const methods = new Map<string, NodeMethodHandler>();
  const host: PierNodePluginHost = {
    deviceId: 'hub-local',
    deviceName: 'Local Hub',
    stateDir,
    config,
    quota: {
      read: async () => {
        throw new Error('Unexpected quota.read in usage node test');
      },
      refresh: async () => {
        throw new Error('Unexpected quota.refresh in usage node test');
      },
      readAll: async () => [],
      refreshAll: async () => [],
    } as unknown as PierNodePluginHost['quota'],
    registerMethod(method, handler) {
      methods.set(method, handler as NodeMethodHandler);
    },
    registerStreamHandler() {},
    resolveLocalPath(inputPath, baseDir = stateDir) {
      return resolve(baseDir, inputPath);
    },
    inspectLocalPath: async () => {
      throw new Error('Unexpected inspectLocalPath in usage node test');
    },
    log() {},
  };

  async function call<T>(method: string, params?: unknown): Promise<T> {
    const handler = methods.get(method);
    assert.ok(handler, `expected node RPC method ${method} to be registered`);
    return (await handler(params, {
      pluginId: 'usage',
      method,
      deviceId: 'hub-local',
      callerPluginId: 'usage',
      signal: new AbortController().signal,
    })) as T;
  }

  return { host, call };
}

test('same-process Hub + local Node share a single UsageStore without creating plugins/usage/usage.sqlite', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-shared-'));
  const claudeRoot = join(dir, 'claude-root');
  const projectDir = join(claudeRoot, 'projects', 'shared-proj');
  await mkdir(projectDir, { recursive: true });
  await writeFile(
    join(projectDir, 'sess-shared.jsonl'),
    makeClaudeTranscriptLine('sess-shared', 'req-1', new Date().toISOString()),
  );

  const serverStore = new UsageStore(dir);
  const { host: serverHost } = createServerHost(dir, [
    {
      agent: 'claude',
      label: 'Claude Code',
      sourcePrefix: 'claude.local',
      rootDir: claudeRoot,
      identityNamespace: 'claude',
    },
  ]);
  const serverCollector = new UsageCollector(serverHost, serverStore, {
    debounceMs: 20,
    pollIntervalMs: 0,
    disableStartupScan: true,
  });
  serverCollector.start();

  const { host: nodeHost, call } = createNodeHost(dir);
  const nodeHandle = registerUsageNode(nodeHost, {
    pollIntervalMs: 50,
    disableAutoDiscovery: true,
  });

  t.after(async () => {
    await nodeHandle.close();
    await serverCollector.close();
    serverStore.close();
    await rm(dir, { recursive: true, force: true });
  });

  assert.equal(nodeHandle.collector.isSharingServerStore, true);
  assert.equal(nodeHandle.collector.store, serverStore);
  assert.equal(existsSync(join(dir, 'usage.sqlite')), true);
  assert.equal(
    existsSync(join(dir, 'plugins', 'usage', 'usage.sqlite')),
    false,
    'must not create duplicate node usage.sqlite when sharing Hub store',
  );

  const rescan = await call<UsageRescanResult>('usage.rescan', { full: false });
  assert.equal(rescan.scannedFiles, 1);
  assert.equal(rescan.callsUpserted, 1);

  const status = await call<UsageNodeStatusResponse>('usage.status', {});
  assert.equal(status.totalCalls, 1);
  assert.equal(status.filesTracked, 1);

  const delta = await call<UsageNodeDeltaResponse>('usage.delta', { scan: false });
  assert.equal(delta.calls.length, 1);
  assert.equal(delta.calls[0]?.rawModel, 'claude-sonnet-4-5');

  const summary = await call<UsageSummaryResponse>('usage.summary', { range: '30d', scan: false });
  assert.equal(summary.totals.callCount, 1);
  assert.equal(summary.totals.totalTokens, 540);

  // Closing the node collector must NOT close the shared Hub store.
  await nodeHandle.close();
  assert.equal(serverStore.getNodeStatusSnapshot().totalCalls, 1);
  assert.equal(existsSync(join(dir, 'plugins', 'usage', 'usage.sqlite')), false);
});

test('reverse init order (Node before Hub) seamlessly attaches to Hub store without duplicate sqlite', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-reverse-'));
  const claudeRoot = join(dir, 'claude-root');
  const projectDir = join(claudeRoot, 'projects', 'rev-proj');
  await mkdir(projectDir, { recursive: true });
  await writeFile(
    join(projectDir, 'sess-rev.jsonl'),
    makeClaudeTranscriptLine('sess-rev', 'req-rev-1', new Date().toISOString()),
  );

  const { host: nodeHost, call } = createNodeHost(dir);
  const nodeHandle = registerUsageNode(nodeHost, {
    pollIntervalMs: 60_000,
    disableAutoDiscovery: true,
  });

  // Before server starts, lazy ownedStore has not touched disk yet.
  assert.equal(nodeHandle.collector.isSharingServerStore, false);
  assert.equal(existsSync(join(dir, 'plugins', 'usage', 'usage.sqlite')), false);

  const serverStore = new UsageStore(dir);
  const { host: serverHost } = createServerHost(dir, [
    {
      agent: 'claude',
      label: 'Claude Code',
      sourcePrefix: 'claude.local',
      rootDir: claudeRoot,
      identityNamespace: 'claude',
    },
  ]);
  const serverCollector = new UsageCollector(serverHost, serverStore, {
    debounceMs: 20,
    pollIntervalMs: 0,
    disableStartupScan: true,
  });
  serverCollector.start();

  t.after(async () => {
    await nodeHandle.close();
    await serverCollector.close();
    serverStore.close();
    await rm(dir, { recursive: true, force: true });
  });

  assert.equal(nodeHandle.collector.isSharingServerStore, true);
  assert.equal(nodeHandle.collector.store, serverStore);

  const status = await call<UsageNodeStatusResponse>('usage.status', { scan: true });
  assert.equal(status.totalCalls, 1);
  assert.equal(existsSync(join(dir, 'plugins', 'usage', 'usage.sqlite')), false);
});

test('standalone Node and explicit pluginDataDir preserve independent UsageStore behavior', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-standalone-'));
  const claudeRoot = join(dir, 'claude-root');
  const projectDir = join(claudeRoot, 'projects', 'standalone-proj');
  await mkdir(projectDir, { recursive: true });
  await writeFile(
    join(projectDir, 'sess-standalone.jsonl'),
    makeClaudeTranscriptLine('sess-standalone', 'req-s-1', new Date().toISOString()),
  );

  // 1) Standalone node (no server bridge at all)
  const standaloneDir = join(dir, 'standalone-state');
  const { host: standaloneHost, call: standaloneCall } = createNodeHost(standaloneDir);
  const standaloneHandle = registerUsageNode(standaloneHost, {
    pollIntervalMs: 0,
    disableAutoDiscovery: true,
    runtimeRoots: [
      {
        agent: 'claude',
        label: 'Claude Code',
        sourcePrefix: 'claude.standalone',
        rootDir: claudeRoot,
        identityNamespace: 'claude',
      },
    ],
  });

  // 2) Same-process Hub + Node with explicit custom pluginDataDir -> must remain isolated
  const sharedDir = join(dir, 'shared-state');
  const customDataDir = join(dir, 'custom-node-usage');
  const serverStore = new UsageStore(sharedDir);
  const { host: serverHost } = createServerHost(sharedDir, [
    {
      agent: 'claude',
      label: 'Claude Code',
      sourcePrefix: 'claude.local',
      rootDir: claudeRoot,
      identityNamespace: 'claude',
    },
  ]);
  const serverCollector = new UsageCollector(serverHost, serverStore, {
    debounceMs: 20,
    pollIntervalMs: 0,
    disableStartupScan: true,
  });
  serverCollector.start();

  const { host: customNodeHost, call: customNodeCall } = createNodeHost(sharedDir);
  const customNodeHandle = registerUsageNode(customNodeHost, {
    pluginDataDir: customDataDir,
    pollIntervalMs: 0,
    disableAutoDiscovery: true,
  });

  t.after(async () => {
    await standaloneHandle.close();
    await customNodeHandle.close();
    await serverCollector.close();
    serverStore.close();
    await rm(dir, { recursive: true, force: true });
  });

  const standaloneStatus = await standaloneCall<UsageNodeStatusResponse>('usage.status', {
    scan: true,
  });
  assert.equal(standaloneStatus.totalCalls, 1);
  assert.equal(existsSync(join(standaloneDir, 'plugins', 'usage', 'usage.sqlite')), true);

  assert.equal(customNodeHandle.collector.isSharingServerStore, false);
  assert.notEqual(customNodeHandle.collector.store, serverStore);
  assert.equal(existsSync(join(customDataDir, 'usage.sqlite')), true);
  const customStatus = await customNodeCall<UsageNodeStatusResponse>('usage.status', {
    scan: true,
  });
  assert.equal(customStatus.totalCalls, 1);
});

test('UsageCollector event cooldown delays rapid event rescans without dropping updates while manual scan runs immediately', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-cooldown-'));
  const claudeRoot = join(dir, 'claude-root');
  const projectDir = join(claudeRoot, 'projects', 'cool-proj');
  const filePath = join(projectDir, 'sess-cool.jsonl');
  await mkdir(projectDir, { recursive: true });
  await writeFile(
    filePath,
    makeClaudeTranscriptLine('sess-cool', 'req-1', new Date().toISOString()),
  );

  const store = new UsageStore(dir);
  const { host, emitEvent } = createServerHost(dir, [
    {
      agent: 'claude',
      label: 'Claude Code',
      sourcePrefix: 'claude.local',
      rootDir: claudeRoot,
      identityNamespace: 'claude',
    },
  ]);
  const collector = new UsageCollector(host, store, {
    debounceMs: 20,
    minEventRescanIntervalMs: 220,
    pollIntervalMs: 0,
    disableStartupScan: true,
  });

  t.after(async () => {
    await collector.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  collector.start();
  const first = await collector.scan();
  assert.equal(first.callsUpserted, 1);

  // Append a second call and fire an event immediately inside cooldown window.
  await writeFile(
    filePath,
    makeClaudeTranscriptLine('sess-cool', 'req-1', new Date().toISOString()) +
      makeClaudeTranscriptLine('sess-cool', 'req-2', new Date().toISOString()),
  );
  emitEvent('turn.completed');

  // After debounceMs (20ms) but well before cooldown (220ms), scan must not have run yet.
  await delay(80);
  assert.equal(store.getNodeStatusSnapshot().totalCalls, 1);

  // After cooldown elapses, the deferred event scan MUST run and capture req-2.
  const deadline = Date.now() + 1000;
  while (store.getNodeStatusSnapshot().totalCalls < 2 && Date.now() < deadline) {
    await delay(15);
  }
  assert.equal(store.getNodeStatusSnapshot().totalCalls, 2);

  // Manual scan() bypasses cooldown and executes immediately.
  await writeFile(
    filePath,
    makeClaudeTranscriptLine('sess-cool', 'req-1', new Date().toISOString()) +
      makeClaudeTranscriptLine('sess-cool', 'req-2', new Date().toISOString()) +
      makeClaudeTranscriptLine('sess-cool', 'req-3', new Date().toISOString()),
  );
  const manualStarted = performance.now();
  const manual = await collector.scan();
  assert.equal(manual.callsUpserted, 1);
  assert.ok(
    performance.now() - manualStarted < 180,
    'manual scan must not wait for event cooldown',
  );
  assert.equal(store.getNodeStatusSnapshot().totalCalls, 3);
});

test('canonicalStateKey resolves nearest existing ancestor realpath for not-yet-created stateDir behind symlink', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-symlink-'));
  const realBase = join(dir, 'real-base');
  const linkBase = join(dir, 'link-base');
  await mkdir(realBase, { recursive: true });
  await symlink(realBase, linkBase, 'dir');

  // Target stateDir does not exist yet on disk when Node initializes before Hub!
  const stateViaLink = join(linkBase, 'nested', 'state');
  const stateViaReal = join(realBase, 'nested', 'state');

  const { host: nodeHost } = createNodeHost(stateViaLink);
  const nodeHandle = registerUsageNode(nodeHost, {
    pollIntervalMs: 60_000,
    disableAutoDiscovery: true,
  });

  const serverStore = new UsageStore(stateViaReal);
  const unregister = registerLocalServerBridge(stateViaReal, {
    listRuntimeRoots: () => [],
    listProviders: () => [],
    listSessionProviders: async () => new Map(),
    store: serverStore,
  });

  t.after(async () => {
    unregister();
    await nodeHandle.close();
    serverStore.close();
    await rm(dir, { recursive: true, force: true });
  });

  assert.equal(getLocalServerBridge(stateViaLink)?.store, serverStore);
  assert.equal(
    nodeHandle.collector.isSharingServerStore,
    true,
    'node registered with symlinked non-existent stateDir must attach when server registers real path',
  );
  assert.equal(nodeHandle.collector.store, serverStore);
});
