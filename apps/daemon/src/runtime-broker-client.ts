import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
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
  brokerAttachmentIsStale,
  BrokerDetachedError,
  BrokerPeer,
  brokerOperationScope,
  brokerRuntimeEnv,
  brokerRuntimeEnvDigest,
  decodeBrokerImage,
  deserializePierError,
  runtimeBrokerProtocolVersion,
  readRuntimeBrokerVersion,
  writeMethods,
  type BrokerAttachment,
  type BrokerBinding,
  type BrokerCall,
  type BrokerCallResult,
  type BrokerEventEnvelope,
  type BrokerExpectedRuntime,
  type BrokerHost,
  type BrokerHostRequest,
  type BrokerMessage,
  type BrokerMethod,
  type BrokerNotification,
  type BrokerOperationRecord,
  type BrokerRequest,
} from './runtime-broker-protocol.ts';
import { BrokerReplacement } from './runtime-broker-replacement.ts';
import { launchBroker, openBrokerSocket } from './runtime-broker-process.ts';

// CLI entry points keep importing these from the client module.
export { inspectRuntimeBroker, stopRuntimeBroker } from './runtime-broker-process.ts';

interface Options {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  journal: JournalStorage;
  events: EventStorage;
  providers: ProviderStore;
  servers: SessionMcpProvider['servers'];
  expectedRuntimes?: BrokerExpectedRuntime[];
  /** Connecting daemon build; defaults to this package's version. */
  hostVersion?: string;
  /** Launch/open a fresh broker socket after a stale broker was shut down. */
  relaunch?: () => Promise<Socket>;
  /** Retry delay after a broker-side runtime_busy (tests use a small value). */
  replaceRetryDelayMs?: number;
}

export class RuntimeBrokerClient {
  readonly bindings: Binding[] = [];
  private readonly options: Options;
  private peer: BrokerPeer;
  private readonly hostVersion: string;
  private readonly replacement: BrokerReplacement;
  private readonly proxiesByAgent = new Map<
    string,
    {
      descriptor: BrokerBinding;
      syncCapabilities: (caps: Pick<BrokerBinding, 'adapter' | 'methods'>) => void;
    }
  >();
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
  /**
   * Held while a stale broker is being shut down and the peer swapped. Normal
   * calls await it so they land on the fresh broker instead of racing the
   * closing handshake and receiving a transient "process is exiting" error.
   */
  private handoffGate: Promise<void> = Promise.resolve();
  private releaseHandoff?: () => void;

  constructor(socket: Socket, options: Options) {
    this.options = options;
    this.hostVersion = options.hostVersion ?? readRuntimeBrokerVersion();
    this.peer = new BrokerPeer(socket, (message) => this.handleMessage(message));
    this.replacement = new BrokerReplacement(
      {
        hasActiveOperations: () => this.active.size > 0,
        requestShutdown: (timeoutMs) => this.peer.request({ method: 'broker.shutdown', timeoutMs }),
        relaunchSocket: async () => {
          if (!this.options.relaunch)
            throw new PierError(
              'runtime_unavailable',
              '缺少运行时托管重启通道，无法自动替换旧版托管进程。',
              503,
            );
          return this.options.relaunch();
        },
        adoptSocket: (nextSocket) => this.adoptSocket(nextSocket),
        onAttemptStart: () => {
          this.handoffGate = new Promise<void>((resolve) => {
            this.releaseHandoff = resolve;
          });
        },
        onAttemptEnd: () => {
          this.releaseHandoff?.();
          this.releaseHandoff = undefined;
        },
      },
      options.replaceRetryDelayMs,
    );
    socket.on('close', () => this.active.clear());
  }

  private async handleMessage(message: BrokerMessage): Promise<unknown> {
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
    await this.request({ method: 'broker.syncHost', host: await this.snapshot() });
  }

  /**
   * Route a regular request through the handoff barrier. Attach/ack/shutdown
   * frames intentionally use the raw peer: they are part of the handshake or
   * replacement itself and must not wait on the gate they hold.
   */
  private async request<T>(message: BrokerRequest | BrokerHostRequest): Promise<T> {
    for (;;) {
      const gate = this.handoffGate;
      await gate;
      if (gate === this.handoffGate) return this.peer.request<T>(message);
    }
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
    this.replacement.onActiveDrained();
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
    this.replacement.onActiveDrained();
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

  async attach(): Promise<boolean> {
    const snapshot = await this.requestAttach();
    await this.applySnapshot(snapshot, 'initial');
    return this.decideReplacement(snapshot);
  }

  private async requestAttach(): Promise<BrokerAttachment> {
    return this.peer.request<BrokerAttachment>({
      method: 'broker.attach',
      version: runtimeBrokerProtocolVersion,
      host: await this.snapshot(),
      hostVersion: this.hostVersion,
    });
  }

  private async applySnapshot(
    snapshot: BrokerAttachment,
    mode: 'initial' | 'refresh',
  ): Promise<void> {
    const { journal, events } = this.options;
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
    if (mode === 'initial') {
      for (const binding of snapshot.bindings) this.bindings.push(this.proxy(binding));
    } else {
      this.refreshBindings(snapshot.bindings);
    }
    for (const message of this.attaching!) this.enqueue(message);
    this.attaching = undefined;
    await this.inbox;
  }

  /**
   * Decide whether the attached broker must be replaced. Idle stale brokers are
   * shut down immediately so `connectRuntimeBroker` relaunches a current one
   * (returns false). Busy stale brokers arm the pending-replace state machine;
   * the drain hooks retry automatically.
   */
  private async decideReplacement(snapshot: BrokerAttachment): Promise<boolean> {
    if (!brokerAttachmentIsStale(snapshot, this.hostVersion)) {
      this.replacement.clear();
      return true;
    }
    this.replacement.markStale();
    if (this.active.size === 0) {
      try {
        await this.peer.request({ method: 'broker.shutdown', timeoutMs: 3_000 });
        return false;
      } catch (error) {
        if (!(error instanceof PierError && error.code === 'runtime_busy')) throw error;
        this.replacement.notifyBusy();
      }
    }
    return true;
  }

  /** Swap in a freshly launched broker socket and re-run the attach handshake. */
  private async adoptSocket(socket: Socket): Promise<void> {
    this.attaching = [];
    this.peer = new BrokerPeer(socket, (message) => this.handleMessage(message));
    socket.on('close', () => this.active.clear());
    const snapshot = await this.requestAttach();
    await this.applySnapshot(snapshot, 'refresh');
  }

  private refreshBindings(fresh: BrokerBinding[]): void {
    for (const descriptor of fresh) {
      const entry = this.proxiesByAgent.get(descriptor.adapter.agent);
      if (!entry) {
        this.bindings.push(this.proxy(descriptor));
        continue;
      }
      // Mutate the descriptor the existing proxy closure captures so the
      // already-published Binding/adapter keeps routing to the new broker while
      // picking up refreshed capabilities and methods.
      entry.syncCapabilities({ adapter: descriptor.adapter, methods: descriptor.methods });
      Object.assign(entry.descriptor, descriptor);
    }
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
    this.proxiesByAgent.set(agent, { descriptor, syncCapabilities });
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
      return await this.request<BrokerCallResult>({ method: 'broker.call', call });
    } finally {
      // Bindings sent before this reply must reach storage before dispatch persists its receipt.
      if (!this.detaching) await this.inbox;
    }
  }

  async detachForShutdown() {
    if (this.detaching) return;
    this.detaching = true;
    this.replacement.dispose();
    this.peer.send({ method: 'broker.detach' });
    this.peer.disconnect(new BrokerDetachedError());
    await this.inbox;
    await Promise.all([...this.releases.values()].map((release) => release()));
    this.releases.clear();
  }
}

export async function connectRuntimeBroker(entryScript: string, options: Options) {
  const relaunch =
    options.relaunch ??
    (async () => {
      await launchBroker(entryScript, options);
      const next = await openBrokerSocket(options.stateDir);
      if (!next) throw new Error('运行时托管进程未监听。');
      return next;
    });
  let socket = await openBrokerSocket(options.stateDir);
  for (;;) {
    if (!socket) {
      await launchBroker(entryScript, options);
      socket = await openBrokerSocket(options.stateDir);
      if (!socket) throw new Error('运行时托管进程未监听。');
    }
    const client = new RuntimeBrokerClient(socket, { ...options, relaunch });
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
