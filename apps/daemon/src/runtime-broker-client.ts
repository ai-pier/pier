import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, readFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { text } from 'node:stream/consumers';
import {
  PierError,
  providerWireApis,
  type Adapter,
  type NativeChange,
  type ProviderWireApi,
  type ResolvedProvider,
  type SessionMcpProvider,
  type SessionMcpScope,
} from '@ai-pier/core';
import { currentSessionMcpScope, runtimeSourcePrefix, type Binding } from '@ai-pier/core/service';
import type { ProviderStore } from './provider-store.ts';
import type { EventStorage } from './storage/event-types.ts';
import type { JournalStorage } from './storage/types.ts';
import {
  adapterMethods,
  BrokerDetachedError,
  BrokerPeer,
  brokerOperationScope,
  brokerRuntimeEnv,
  brokerRuntimeEnvDigest,
  decodeBrokerImage,
  deserializePierError,
  runtimeBrokerCommand,
  runtimeBrokerPaths,
  runtimeBrokerProtocolVersion,
  writeMethods,
  type BrokerAttachment,
  type BrokerBinding,
  type BrokerCall,
  type BrokerCallResult,
  type BrokerEventEnvelope,
  type BrokerExpectedRuntime,
  type BrokerHost,
  type BrokerHostRequest,
  type BrokerMethod,
  type BrokerNotification,
  type BrokerOperationRecord,
  type BrokerStatus,
} from './runtime-broker-protocol.ts';

interface Options {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  journal: JournalStorage;
  events: EventStorage;
  providers: ProviderStore;
  servers: SessionMcpProvider['servers'];
  expectedRuntimes?: BrokerExpectedRuntime[];
}

async function launch(entryScript: string, { stateDir, env = process.env }: Options) {
  const bridge = spawn(process.execPath, [entryScript, runtimeBrokerCommand], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    env: { ...env, PIER_STATE_DIR: stateDir },
  });
  const result = bridge.stdio[3];
  const start = bridge.stdio[4];
  if (!(result instanceof Readable) || !(start instanceof Writable))
    throw new Error('无法建立运行时托管交接通道。');
  const reply = text(result);
  const [code] = await once(bridge, 'exit');
  if (code !== 0) throw new Error('运行时托管交接失败。');
  // Only start after the intermediate parent is reaped, outside the daemon's process tree.
  start.end('start');
  const message = await reply;
  // The resident executor keeps stdin open. Release both ends of the full-duplex
  // handoff pipes once it has acknowledged startup.
  start.destroy();
  result.destroy();
  if (!message) throw new Error('未收到运行时托管就绪确认。');
  const ready = JSON.parse(message);
  if (ready.error) throw new Error(ready.error);
}

async function openSocket(stateDir: string) {
  const { metaFile } = runtimeBrokerPaths(stateDir);
  try {
    const { socketPath } = JSON.parse(readFileSync(metaFile, 'utf8'));
    const stat = lstatSync(socketPath);
    if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600)
      throw new Error('运行时托管套接字权限异常。');
    const socket = createConnection(socketPath);
    await once(socket, 'connect');
    return socket;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw error;
  }
}

export async function inspectRuntimeBroker(
  stateDir: string,
): Promise<BrokerStatus | { running: false }> {
  const socket = await openSocket(stateDir);
  if (!socket) return { running: false };
  const peer = new BrokerPeer(socket, async () => {});
  try {
    return await peer.request<BrokerStatus>({ method: 'broker.status' });
  } finally {
    peer.disconnect();
  }
}

export async function stopRuntimeBroker(stateDir: string, { force = false } = {}) {
  const socket = await openSocket(stateDir);
  if (!socket) return { stopped: false };
  const peer = new BrokerPeer(socket, async () => {});
  try {
    return await peer.request<{ stopped: boolean; pid?: number }>({
      method: 'broker.shutdown',
      force,
    });
  } finally {
    peer.disconnect();
  }
}

export class RuntimeBrokerClient {
  readonly bindings: Binding[] = [];
  private readonly options: Options;
  private readonly peer: BrokerPeer;
  private readonly active = new Set<string>();
  private readonly local = new Set<string>();
  private readonly observers = new Map<string, (change: NativeChange) => void>();
  private readonly hints = new Map<string, NativeChange[]>();
  private readonly releases = new Map<string, NonNullable<ResolvedProvider['release']>>();
  private epoch = '';
  private cursor = 0;
  private profiles = '';
  private detaching = false;
  private inbox = Promise.resolve();
  private attaching: BrokerNotification[] | undefined = [];

  constructor(socket: Socket, options: Options) {
    this.options = options;
    this.peer = new BrokerPeer(socket, async (message) => {
      switch (message.method) {
        case 'host.providers.models':
        case 'host.providers.resolve':
        case 'host.providers.release':
          return this.hostCall(message);
        case 'broker.event':
        case 'broker.binding':
        case 'broker.operation':
          if (this.attaching) this.attaching.push(message);
          else return this.enqueue(message);
          break;
        default:
          throw new PierError('invalid_request', '无效的托管通知。', 400);
      }
    });
    socket.on('close', () => this.active.clear());
  }

  private async hostCall(message: BrokerHostRequest) {
    const { providers } = this.options;
    switch (message.method) {
      case 'host.providers.models':
        return providers.replyModels(message.providerId, message.options);
      case 'host.providers.resolve': {
        const { release, ...resolved } = await providers.resolve(
          message.providerId,
          message.wireApis,
        );
        if (!release) return resolved;
        const releaseId = randomUUID();
        this.releases.set(releaseId, release);
        return { ...resolved, releaseId };
      }
      case 'host.providers.release': {
        const release = this.releases.get(message.releaseId);
        this.releases.delete(message.releaseId);
        await release?.();
      }
    }
  }

  private async snapshot(): Promise<BrokerHost> {
    const { journal, providers } = this.options;
    const providerProfiles = providers.list();
    this.profiles = JSON.stringify(providerProfiles);
    const compatibleProviders = Object.fromEntries(
      providerWireApis.map((api) => [api, providers.list({ wireApis: [api] }).map((p) => p.id)]),
    ) as Record<ProviderWireApi, string[]>;
    const hostEnv = this.options.env ?? process.env;
    return {
      ...(await journal.runtimeBindings()),
      providerProfiles,
      compatibleProviders,
      runtimeEnv: brokerRuntimeEnv(hostEnv),
      runtimeEnvDigest: brokerRuntimeEnvDigest(hostEnv),
      ...(this.options.expectedRuntimes && { expectedRuntimes: this.options.expectedRuntimes }),
    };
  }

  async syncHost() {
    await this.peer.request({ method: 'broker.syncHost', host: await this.snapshot() });
  }

  isOperationActive(requestId: string) {
    return this.active.has(requestId);
  }

  private async reconcile(operation: BrokerOperationRecord) {
    if (operation.state === 'in_flight') {
      this.active.add(operation.requestId);
      return;
    }
    await this.options.journal.reconcileOperation(operation.requestId, operation, {
      notifyPendingCreated: true,
    });
    this.active.delete(operation.requestId);
  }

  private async event(event: BrokerEventEnvelope) {
    if (event.epoch !== this.epoch) throw new Error('托管事件来自其他进程。');
    if (event.seq <= this.cursor) return;
    const { events } = this.options;
    if (event.type === 'stream_update') {
      await events.applyBrokerStream(
        this.epoch,
        event.seq,
        event.session,
        event.request,
        event.update,
      );
    } else {
      const listener = this.observers.get(event.agent);
      if (listener) listener(event.change);
      else {
        // Serve registers its observer onReady. A second restart before that hook
        // must not lose a terminal transition once the replay cursor is committed.
        if (event.change.transition)
          await events.queueNative(event.sessionId, event.change.transition);
        const hints = this.hints.get(event.agent) ?? [];
        hints.push(event.change);
        this.hints.set(event.agent, hints);
      }
      await events.advanceBrokerCursor(this.epoch, event.seq);
    }
    this.cursor = event.seq;
  }

  private acknowledge(requestId: string) {
    this.local.delete(requestId);
    this.active.delete(requestId);
    this.peer.send({ method: 'broker.ack', epoch: this.epoch, operations: [requestId] });
  }

  private enqueue(message: BrokerNotification) {
    const next = this.inbox.then(async () => {
      if (this.detaching) return;
      const epoch = this.epoch;
      try {
        switch (message.method) {
          case 'broker.binding':
            await this.options.journal.applyRuntimeBinding(message.mutation);
            this.peer.send({ method: 'broker.ack', epoch, bindingSeq: message.mutation.seq });
            break;
          case 'broker.event':
            await this.event(message.event);
            this.peer.send({ method: 'broker.ack', epoch, seq: message.event.seq });
            break;
          case 'broker.operation':
            // Live dispatch ACKs only after its journal transaction commits.
            if (this.local.has(message.operation.requestId)) break;
            await this.reconcile(message.operation);
            this.acknowledge(message.operation.requestId);
            break;
        }
      } catch (error) {
        // Isolate a single malformed or transiently failing notification so
        // this.inbox never becomes permanently rejected and wedges future calls.
        console.error(
          `[ai-pier] broker notification failed (${message.method}):`,
          error instanceof Error ? error.message : String(error),
        );
      }
    });
    this.inbox = next;
    return next;
  }

  async attach() {
    const { journal, events } = this.options;
    const snapshot = await this.peer.request<BrokerAttachment>({
      method: 'broker.attach',
      version: runtimeBrokerProtocolVersion,
      host: await this.snapshot(),
    });
    this.epoch = snapshot.epoch;
    journal.setActiveOperationProbe?.((id) => this.isOperationActive(id));
    for (const mutation of snapshot.bindingMutations) await journal.applyRuntimeBinding(mutation);
    for (const operation of snapshot.activeOperations) await this.reconcile(operation);
    for (const operation of snapshot.settledOperations) await this.reconcile(operation);
    this.cursor = await events.brokerCursor(this.epoch);
    for (const event of snapshot.replayEvents) await this.event(event);
    await this.peer.request({
      method: 'broker.ack',
      epoch: this.epoch,
      seq: this.cursor,
      bindingSeq: snapshot.bindingMutations.at(-1)?.seq,
      operations: snapshot.settledOperations.map((operation) => operation.requestId),
    });
    for (const binding of snapshot.bindings) this.bindings.push(this.proxy(binding));
    for (const message of this.attaching!) this.enqueue(message);
    this.attaching = undefined;
    await this.inbox;
    if ((snapshot.reloadRecommended || snapshot.pendingUpgrade) && this.active.size === 0) {
      try {
        await this.peer.request({ method: 'broker.shutdown', timeoutMs: 3_000 });
        return false;
      } catch (error) {
        if (!(error instanceof PierError && error.code === 'runtime_busy')) throw error;
      }
    }
    return true;
  }

  private proxy(descriptor: BrokerBinding): Binding {
    const { adapter: capabilities, methods, mcpSources, ...binding } = descriptor;
    const { agent } = capabilities;
    const metadata = new Map<string, NonNullable<BrokerCallResult['bindings']>[number]>();
    const adapter = {
      ...capabilities,
      pierMcpAccess: (nativeId: string) => metadata.get(nativeId)?.access,
      sessionProvider: (nativeId: string) => metadata.get(nativeId)?.provider,
      observe: async (listener: (change: NativeChange) => void) => {
        this.observers.set(agent, listener);
        for (const hint of this.hints.get(agent) ?? []) listener(hint);
        this.hints.delete(agent);
        return () => {
          this.observers.delete(agent);
        };
      },
    } as Adapter;
    const attachMethod = (method: BrokerMethod) => {
      Object.assign(adapter, {
        [method]: async (...args: unknown[]) => {
          const result = await this.call(descriptor, method, args);
          if (result.capabilities) syncCapabilities(result.capabilities);
          for (const item of result.bindings ?? []) metadata.set(item.nativeId, item);
          if (method === 'list' && typeof args[0] === 'function')
            for (const issue of result.issues ?? []) args[0](deserializePierError(issue));
          return method === 'readImage' ? decodeBrokerImage(result.value as string) : result.value;
        },
      });
    };
    const syncCapabilities = (caps: Pick<BrokerBinding, 'adapter' | 'methods'>) => {
      Object.assign(adapter, caps.adapter);
      descriptor.adapter = caps.adapter;
      descriptor.methods = caps.methods;
      const allowed = new Set(caps.methods);
      for (const name of adapterMethods) {
        if (allowed.has(name)) {
          if (typeof adapter[name] !== 'function') attachMethod(name);
        } else if (name in adapter) {
          delete (adapter as unknown as Record<string, unknown>)[name];
        }
      }
    };
    for (const method of methods) attachMethod(method);
    return { ...binding, adapter };
  }

  private async call(binding: BrokerBinding, method: BrokerMethod, args: unknown[]) {
    if (this.detaching) throw new BrokerDetachedError();
    const { journal, providers, servers } = this.options;
    if (JSON.stringify(providers.list()) !== this.profiles) await this.syncHost();
    const { agent } = binding.adapter;
    const context = writeMethods.has(method) ? brokerOperationScope.getStore() : undefined;
    const options = args[method === 'fork' ? 1 : 4] as { requestId?: string } | undefined;
    const operationId =
      context?.requestId ?? (method === 'answerQuestion' ? String(args[2]) : options?.requestId);
    let scope: SessionMcpScope | undefined = currentSessionMcpScope();
    if (!scope && (method === 'create' || method === 'fork')) scope = { requestId: operationId };
    else if (!scope && typeof args[0] === 'string' && method !== 'createModels') {
      const prefix = runtimeSourcePrefix(binding.identityNamespace ?? agent, binding.source);
      scope = { nativeId: args[0], sessionId: prefix + '.' + args[0] };
    }
    const wireArgs =
      method === 'readQuota' && args[0] && typeof args[0] === 'object'
        ? [{ ...(args[0] as Record<string, unknown>), signal: undefined }]
        : args;
    const call: BrokerCall = {
      agent,
      args: wireArgs,
      method,
      operationId,
      scope,
      cwd: context?.cwd,
      reportIssues: method === 'list' && typeof args[0] === 'function',
    };
    if (binding.mcpSources.length) {
      const scopedMcpServers: NonNullable<BrokerCall['scopedMcpServers']> = {};
      call.mcpServers = Object.fromEntries(
        binding.mcpSources.map((source) => {
          const scopedProvider = journal.sessionMcp(source, servers);
          const restrictedIds = journal.sessionCredentials.restrictedNativeIds(source);
          if (restrictedIds.length > 0) {
            scopedMcpServers[source] = Object.fromEntries(
              restrictedIds.map((nativeId) => [
                nativeId,
                {
                  read: scopedProvider.servers('read', { nativeId }),
                  'read-write': scopedProvider.servers('read-write', { nativeId }),
                },
              ]),
            );
          }
          const provider = journal.sessionMcp(source, (access, effectiveScope) => {
            if (effectiveScope?.restrictedPluginId) call.mcpCeiling = access;
            return servers(access, effectiveScope);
          });
          return [
            source,
            {
              read: provider.servers('read', scope),
              'read-write': provider.servers('read-write', scope),
            },
          ];
        }),
      );
      if (Object.keys(scopedMcpServers).length > 0) call.scopedMcpServers = scopedMcpServers;
    }
    if (operationId && context) {
      this.active.add(operationId);
      this.local.add(operationId);
      context.onSettled = () => this.acknowledge(operationId);
    }
    try {
      return await this.peer.request<BrokerCallResult>({ method: 'broker.call', call });
    } finally {
      // Bindings sent before this reply must reach storage before dispatch persists its receipt.
      if (!this.detaching) await this.inbox;
    }
  }

  async detachForShutdown() {
    if (this.detaching) return;
    this.detaching = true;
    this.peer.send({ method: 'broker.detach' });
    this.peer.disconnect(new BrokerDetachedError());
    await this.inbox;
    await Promise.all([...this.releases.values()].map((release) => release()));
    this.releases.clear();
  }
}

export async function connectRuntimeBroker(entryScript: string, options: Options) {
  let socket = await openSocket(options.stateDir);
  for (;;) {
    if (!socket) {
      await launch(entryScript, options);
      socket = await openSocket(options.stateDir);
      if (!socket) throw new Error('运行时托管进程未监听。');
    }
    const client = new RuntimeBrokerClient(socket, options);
    try {
      if (await client.attach()) return client;
    } catch (error) {
      await client.detachForShutdown();
      throw error;
    }
    await client.detachForShutdown();
    socket = undefined;
  }
}
