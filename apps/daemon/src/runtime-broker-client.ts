import type { Socket } from 'node:net';
import {
  PierError,
  type NativeChange,
  type ResolvedProvider,
  type RuntimeBrokerReloadResult,
  type RuntimeBrokerStatusSummary,
  type SessionMcpProvider,
} from '@ai-pier/core';
import type { Binding } from '@ai-pier/core/service';
import type { ProviderStore } from './provider-store.ts';
import type { EventStorage } from './storage/event-types.ts';
import type { JournalStorage } from './storage/types.ts';
import {
  brokerAttachmentIsStale,
  BrokerDetachedError,
  BrokerPeer,
  brokerOperationScope,
  GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS,
  runtimeBrokerProtocolVersion,
  readRuntimeBrokerVersion,
  writeMethods,
  type BrokerAttachment,
  type BrokerBinding,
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
  type BrokerStatus,
} from './runtime-broker-protocol.ts';
import { createBrokerControl, type RuntimeBrokerControl } from './runtime-broker-control.ts';
import {
  buildBrokerCall,
  buildBrokerHostSnapshot,
  createBrokerProxy,
  dispatchBrokerHostCall,
  type BrokerProxyEntry,
} from './runtime-broker-proxy.ts';
import { BrokerReconnect } from './runtime-broker-reconnect.ts';
import { BrokerReplacement } from './runtime-broker-replacement.ts';
import { openBrokerSocket, openOrLaunchBrokerSocket } from './runtime-broker-process.ts';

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
  /** Exponential backoff bounds for unexpected broker disconnect recovery. */
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

export class RuntimeBrokerClient {
  readonly bindings: Binding[] = [];
  private readonly options: Options;
  private peer: BrokerPeer;
  private readonly hostVersion: string;
  private readonly replacement: BrokerReplacement;
  private readonly reconnect: BrokerReconnect;
  private readonly proxiesByAgent = new Map<string, BrokerProxyEntry>();
  private readonly active = new Set<string>();
  private readonly local = new Set<string>();
  private readonly observers = new Map<string, (change: NativeChange) => void>();
  private readonly hints = new Map<string, NativeChange[]>();
  private readonly releases = new Map<string, NonNullable<ResolvedProvider['release']>>();
  private epoch = '';
  private cursor = 0;
  private profiles = '';
  private attached = false;
  private detaching = false;
  private manualReloading = false;
  private readonly controller: RuntimeBrokerControl;
  private inbox = Promise.resolve();
  private attaching: BrokerNotification[] | undefined = [];
  /**
   * Held while a stale broker is being replaced or an unexpectedly dropped
   * broker is being relaunched. Normal calls await it so they land on the
   * fresh broker instead of racing a closing handshake or failing permanently.
   */
  private handoffCount = 0;
  private handoffGate: Promise<void> = Promise.resolve();
  private releaseHandoff?: () => void;

  constructor(socket: Socket, options: Options) {
    this.options = options;
    this.hostVersion = options.hostVersion ?? readRuntimeBrokerVersion();
    this.peer = this.bindPeer(socket);
    let releaseReplacementHandoff: (() => void) | undefined;
    this.reconnect = new BrokerReconnect(
      {
        isReplacementRunning: () => this.replacement.isRunning || this.manualReloading,
        cancelReplacementRetry: () => this.replacement.cancelPendingRetry(),
        isPeerClosed: () => this.peer.isClosed,
        relaunchSocket: () => this.relaunchSocket(),
        adoptSocket: (nextSocket) => this.adoptSocket(nextSocket),
        acquireHandoff: () => this.acquireHandoff(),
        onReconnected: () => this.handleReconnected(),
        onAttemptFailed: (error, nextDelayMs) => {
          console.error(
            `[ai-pier] broker reconnect failed (retry in ${nextDelayMs}ms):`,
            error instanceof Error ? error.message : String(error),
          );
        },
      },
      {
        baseDelayMs: options.reconnectBaseDelayMs,
        maxDelayMs: options.reconnectMaxDelayMs,
      },
    );
    this.replacement = new BrokerReplacement(
      {
        hasActiveOperations: () => this.active.size > 0,
        canReplace: () =>
          !this.detaching &&
          !this.manualReloading &&
          !this.reconnect.isDisconnected &&
          !this.reconnect.isRunning,
        requestShutdown: (timeoutMs) => this.peer.request({ method: 'broker.shutdown', timeoutMs }),
        relaunchSocket: () => this.relaunchSocket(),
        adoptSocket: async (nextSocket) => {
          await this.adoptSocket(nextSocket);
          this.reconnect.markConnected();
        },
        onAttemptStart: () => {
          releaseReplacementHandoff = this.acquireHandoff();
        },
        onAttemptEnd: () => {
          releaseReplacementHandoff?.();
          releaseReplacementHandoff = undefined;
          this.reconnect.onReplacementFinished(this.peer.isClosed);
        },
      },
      options.replaceRetryDelayMs,
    );
    this.controller = createBrokerControl({
      stateDir: this.options.stateDir,
      hostVersion: this.hostVersion,
      agents: () => this.bindings.map((binding) => binding.adapter.agent),
      isDetaching: () => this.detaching,
      isPeerClosed: () => this.peer.isClosed,
      hasActiveOperations: () => this.active.size > 0,
      activeOperationCount: () => this.active.size,
      isReplacementPending: () => this.replacement.pending,
      waitForHandoff: () => this.waitForReady(false),
      acquireHandoff: () => this.acquireHandoff(),
      setManualReloading: (running) => {
        this.manualReloading = running;
      },
      cancelReplacementRetry: () => this.replacement.cancelPendingRetry(),
      requestStatus: () => this.request<BrokerStatus>({ method: 'broker.status' }),
      requestStatusRaw: () => this.peer.request<BrokerStatus>({ method: 'broker.status' }),
      requestShutdown: (shutdownOpts) =>
        this.peer.request<{ stopped?: boolean; pid?: number }>({
          method: 'broker.shutdown',
          ...shutdownOpts,
        }),
      relaunchSocket: () => this.relaunchSocket(),
      adoptSocket: (nextSocket) => this.adoptSocket(nextSocket),
      markConnected: () => this.reconnect.markConnected(),
      onReconnected: () => this.handleReconnected(),
      onReloadFinished: () => this.reconnect.onReplacementFinished(this.peer.isClosed),
      onBusyRejected: () => {
        if (!this.active.size) this.replacement.notifyBusy();
      },
    });
  }

  private relaunchSocket(): Promise<Socket> {
    if (!this.options.relaunch) {
      return Promise.reject(
        new PierError(
          'runtime_unavailable',
          '缺少运行时托管重启通道，无法自动恢复运行时托管进程。',
          503,
        ),
      );
    }
    return this.options.relaunch();
  }

  private acquireHandoff(): () => void {
    if (this.handoffCount === 0) {
      this.handoffGate = new Promise<void>((resolve) => {
        this.releaseHandoff = resolve;
      });
    }
    this.handoffCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.handoffCount = Math.max(0, this.handoffCount - 1);
      if (this.handoffCount === 0) {
        this.releaseHandoff?.();
        this.releaseHandoff = undefined;
      }
    };
  }

  private bindPeer(socket: Socket): BrokerPeer {
    const peer = new BrokerPeer(socket, (message) => this.handleMessage(message));
    socket.on('close', () => this.handleSocketClose(peer));
    return peer;
  }

  private handleSocketClose(closedPeer: BrokerPeer): void {
    // Ignore delayed close events from sockets already superseded by adoptSocket().
    if (closedPeer !== this.peer) return;
    this.active.clear();
    this.local.clear();
    void this.releaseProviders();
    if (this.detaching || !this.attached || this.replacement.isRunning || this.manualReloading)
      return;
    if (!this.options.relaunch) return;
    this.reconnect.markDisconnected({ immediate: true });
  }

  private handleReconnected(): void {
    if (this.detaching) return;
    const requestCatalog = this.options.events.requestCatalog;
    if (typeof requestCatalog === 'function') {
      void Promise.resolve(requestCatalog.call(this.options.events)).catch(() => undefined);
    }
  }

  private async releaseProviders(): Promise<void> {
    if (this.releases.size === 0) return;
    const pending = [...this.releases.values()];
    this.releases.clear();
    await Promise.allSettled(pending.map((release) => release()));
  }

  private async handleMessage(message: BrokerMessage): Promise<unknown> {
    switch (message.method) {
      case 'host.providers.models':
      case 'host.providers.resolve':
      case 'host.providers.release':
        return dispatchBrokerHostCall(message, this.options.providers, this.releases);
      case 'broker.event':
      case 'broker.binding':
      case 'broker.operation':
      case 'broker.capabilities':
        if (this.attaching) this.attaching.push(message);
        else return this.enqueue(message);
        break;
      default:
        throw new PierError('invalid_request', '无效的托管通知。', 400);
    }
  }

  private async snapshot(): Promise<BrokerHost> {
    const { host, profilesJson } = await buildBrokerHostSnapshot({
      journal: this.options.journal,
      providers: this.options.providers,
      env: this.options.env,
      expectedRuntimes: this.options.expectedRuntimes,
    });
    this.profiles = profilesJson;
    return host;
  }

  async syncHost() {
    await this.request({ method: 'broker.syncHost', host: await this.snapshot() });
  }

  /** Await any active handoff; starts/joins single-flight reconnect when disconnected. */
  private async waitForReady(allowReconnect = true): Promise<void> {
    if (this.detaching) throw new BrokerDetachedError();
    if (allowReconnect && this.reconnect.isDisconnected) {
      void this.reconnect.ensureConnected();
    }
    for (;;) {
      if (this.detaching) throw new BrokerDetachedError();
      const gate = this.handoffGate;
      await gate;
      if (this.detaching) throw new BrokerDetachedError();
      if (gate === this.handoffGate) return;
    }
  }

  /**
   * Route a regular request through the handoff barrier. Attach/ack/shutdown
   * frames intentionally use the raw peer: they are part of the handshake or
   * replacement itself and must not wait on the gate they hold.
   */
  private async request<T>(
    message: BrokerRequest | BrokerHostRequest,
    allowReconnect = true,
  ): Promise<T> {
    await this.waitForReady(allowReconnect);
    return this.peer.request<T>(message);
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
    if (!this.peer.isClosed && this.epoch) {
      this.peer.send({ method: 'broker.ack', epoch: this.epoch, operations: [requestId] });
    }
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
          case 'broker.capabilities':
            this.proxiesByAgent.get(message.agent)?.syncCapabilities(message.capabilities);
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
    const keep = await this.decideReplacement(snapshot);
    if (keep) {
      this.attached = true;
      if (this.peer.isClosed && !this.detaching && this.options.relaunch) {
        this.reconnect.markDisconnected({ immediate: true });
      }
    }
    return keep;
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
        await this.peer.request({
          method: 'broker.shutdown',
          timeoutMs: GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS,
        });
        return false;
      } catch (error) {
        if (!(error instanceof PierError && error.code === 'runtime_busy')) throw error;
        this.replacement.notifyBusy();
      }
    } else this.replacement.noteDeferred('active_operations');
    return true;
  }

  /** Swap in a freshly launched broker socket and re-run the attach handshake. */
  private async adoptSocket(socket: Socket): Promise<void> {
    const nextPeer = this.bindPeer(socket);
    this.attaching = [];
    this.peer = nextPeer;
    try {
      const snapshot = await this.requestAttach();
      await this.applySnapshot(snapshot, 'refresh');
      this.syncReplacementAfterAdopt(snapshot);
    } catch (error) {
      this.attaching = undefined;
      nextPeer.disconnect(error instanceof Error ? error : undefined);
      throw error;
    }
  }

  private syncReplacementAfterAdopt(snapshot: BrokerAttachment): void {
    if (!brokerAttachmentIsStale(snapshot, this.hostVersion)) {
      this.replacement.clear();
      return;
    }
    this.replacement.markStale();
    if (this.active.size === 0) this.replacement.notifyBusy();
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
    const { binding, entry } = createBrokerProxy(descriptor, {
      call: (target, method, args) => this.call(target, method, args),
      observers: this.observers,
      hints: this.hints,
    });
    this.proxiesByAgent.set(descriptor.adapter.agent, entry);
    return binding;
  }

  private async call(binding: BrokerBinding, method: BrokerMethod, args: unknown[]) {
    if (this.detaching) throw new BrokerDetachedError();
    await this.waitForReady(true);
    const { journal, providers, servers } = this.options;
    if (JSON.stringify(await providers.listAsync()) !== this.profiles) {
      await this.request({ method: 'broker.syncHost', host: await this.snapshot() }, false);
    }
    const context = writeMethods.has(method) ? brokerOperationScope.getStore() : undefined;
    const { call, operationId } = buildBrokerCall({
      binding,
      method,
      args,
      context,
      journal,
      servers,
    });
    if (operationId && context) {
      this.active.add(operationId);
      this.local.add(operationId);
      context.onSettled = () => this.acknowledge(operationId);
    }
    try {
      return await this.request<BrokerCallResult>({ method: 'broker.call', call }, false);
    } finally {
      // Bindings sent before this reply must reach storage before dispatch persists its receipt.
      if (!this.detaching) await this.inbox;
    }
  }

  inspectStatus(): Promise<RuntimeBrokerStatusSummary> {
    return this.controller.status();
  }

  reload(options?: { force?: boolean }): Promise<RuntimeBrokerReloadResult> {
    return this.controller.reload(options);
  }

  control(): RuntimeBrokerControl {
    return this.controller;
  }

  async detachForShutdown() {
    if (this.detaching) return;
    this.detaching = true;
    this.replacement.dispose();
    this.reconnect.dispose();
    this.peer.send({ method: 'broker.detach' });
    this.peer.disconnect(new BrokerDetachedError());
    await this.inbox;
    await this.releaseProviders();
  }
}

export async function connectRuntimeBroker(entryScript: string, options: Options) {
  const relaunch = options.relaunch ?? (() => openOrLaunchBrokerSocket(entryScript, options));
  let socket = await openBrokerSocket(options.stateDir);
  for (;;) {
    socket ??= await openOrLaunchBrokerSocket(entryScript, options);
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
