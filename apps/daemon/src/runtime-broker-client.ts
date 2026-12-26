import type { Socket } from 'node:net';
import {
  PierError,
  type NativeChange,
  type ResolvedProvider,
  type RuntimeBrokerReloadResult,
  type RuntimeBrokerStatusSummary,
} from '@ai-pier/core';
import type { Binding } from '@ai-pier/core/service';
import {
  BROKER_ATTACH_TIMEOUT_MS,
  BROKER_CONTROL_TIMEOUT_MS,
  brokerAttachmentIsStale,
  BrokerDetachedError,
  BrokerPeer,
  brokerOperationScope,
  DEFAULT_STATUS_PROBE_TIMEOUT_MS,
  GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS,
  runtimeBrokerProtocolVersion,
  readRuntimeBrokerVersion,
  writeMethods,
  type BrokerAttachment,
  type BrokerBinding,
  type BrokerCallResult,
  type BrokerEventEnvelope,
  type BrokerHost,
  type BrokerHostRequest,
  type BrokerMessage,
  type BrokerMethod,
  type BrokerNotification,
  type BrokerOperationRecord,
  type BrokerRequest,
  type BrokerRuntimeFailure,
  type BrokerStatus,
} from './runtime-broker-protocol.ts';
import { createBrokerControl, type RuntimeBrokerControl } from './runtime-broker-control.ts';
import {
  BrokerHandoffBarrier,
  buildBrokerCall,
  buildBrokerHostSnapshot,
  createBrokerProxy,
  dispatchBrokerHostCall,
  refreshBrokerBindings,
  type BrokerProxyEntry,
  type RuntimeBrokerClientOptions,
} from './runtime-broker-proxy.ts';
import { BrokerReconnect } from './runtime-broker-reconnect.ts';
import { BrokerReplacement } from './runtime-broker-replacement.ts';
import { openBrokerSocket, openOrLaunchBrokerSocket } from './runtime-broker-process.ts';

// CLI entry points keep importing these from the client module.
export { inspectRuntimeBroker, stopRuntimeBroker } from './runtime-broker-process.ts';

export class RuntimeBrokerClient {
  readonly bindings: Binding[] = [];
  private _runtimeFailures: BrokerRuntimeFailure[] = [];
  private readonly options: RuntimeBrokerClientOptions;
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
  private brokerSupportsCancel = false;
  private cursor = 0;
  private profiles = '';
  private attached = false;
  private detaching = false;
  private manualReloading = false;
  private readonly controller: RuntimeBrokerControl;
  private inbox = Promise.resolve();
  private attaching: BrokerNotification[] | undefined = [];
  private readonly handoff = new BrokerHandoffBarrier();

  constructor(socket: Socket, options: RuntimeBrokerClientOptions) {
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
        requestShutdown: (timeoutMs) =>
          this.peer.request(
            { method: 'broker.shutdown', timeoutMs },
            { timeoutMs: (timeoutMs ?? GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS) + 3_000 },
          ),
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
      requestStatus: () =>
        this.request<BrokerStatus>(
          { method: 'broker.status' },
          true,
          DEFAULT_STATUS_PROBE_TIMEOUT_MS + 3_000,
        ),
      requestStatusRaw: () =>
        this.peer.request<BrokerStatus>(
          { method: 'broker.status' },
          { timeoutMs: DEFAULT_STATUS_PROBE_TIMEOUT_MS + 3_000 },
        ),
      requestShutdown: (shutdownOpts) =>
        this.peer.request<{ stopped?: boolean; pid?: number }>(
          { method: 'broker.shutdown', ...shutdownOpts },
          { timeoutMs: (shutdownOpts.timeoutMs ?? GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS) + 3_000 },
        ),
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
    return (
      this.options.relaunch?.() ??
      Promise.reject(
        new PierError(
          'runtime_unavailable',
          '缺少运行时托管重启通道，无法自动恢复运行时托管进程。',
          503,
        ),
      )
    );
  }

  private acquireHandoff(): () => void {
    return this.handoff.acquire();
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
      resolveExpectedRuntimes: this.options.resolveExpectedRuntimes,
    });
    this.profiles = profilesJson;
    return host;
  }

  async syncHost() {
    await this.request(
      { method: 'broker.syncHost', host: await this.snapshot() },
      true,
      BROKER_CONTROL_TIMEOUT_MS,
    );
  }

  /** Await any active handoff; starts/joins single-flight reconnect when disconnected. */
  private async waitForReady(allowReconnect = true): Promise<void> {
    if (this.detaching) throw new BrokerDetachedError();
    if (allowReconnect) {
      if (this.reconnect.isDisconnected) {
        void this.reconnect.ensureConnected();
      } else if (
        this.peer.isClosed &&
        this.attached &&
        !this.replacement.isRunning &&
        !this.manualReloading &&
        this.options.relaunch
      ) {
        this.reconnect.markDisconnected({ immediate: true });
      }
    }
    await this.handoff.wait(
      () => this.detaching,
      () => new BrokerDetachedError(),
    );
  }

  /** Route a regular request through the handoff barrier. */
  private async request<T>(
    message: BrokerRequest | BrokerHostRequest,
    allowReconnect = true,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    await this.waitForReady(allowReconnect);
    return this.peer.request<T>(
      message,
      timeoutMs || signal
        ? { ...(timeoutMs && { timeoutMs }), ...(signal && { signal }) }
        : undefined,
    );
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

  get runtimeFailures(): readonly BrokerRuntimeFailure[] {
    return this._runtimeFailures;
  }

  private acknowledge(requestId: string, sendBrokerAck = true) {
    this.local.delete(requestId);
    this.active.delete(requestId);
    if (sendBrokerAck && !this.peer.isClosed && this.epoch) {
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

  async attach(allowInitialShutdown = true): Promise<boolean> {
    const snapshot = await this.requestAttach();
    await this.applySnapshot(snapshot, 'initial');
    const keep = await this.decideReplacement(snapshot, allowInitialShutdown);
    if (!keep) return false;
    this.attached = true;
    if (this.peer.isClosed && !this.detaching && this.options.relaunch) {
      this.reconnect.markDisconnected({ immediate: true });
    }
    return true;
  }

  private async requestAttach(): Promise<BrokerAttachment> {
    return this.peer.request<BrokerAttachment>(
      {
        method: 'broker.attach',
        version: runtimeBrokerProtocolVersion,
        host: await this.snapshot(),
        hostVersion: this.hostVersion,
      },
      { timeoutMs: BROKER_ATTACH_TIMEOUT_MS },
    );
  }

  private async applySnapshot(
    snapshot: BrokerAttachment,
    mode: 'initial' | 'refresh',
  ): Promise<void> {
    const { journal, events } = this.options;
    this.epoch = snapshot.epoch;
    this.brokerSupportsCancel = snapshot.capabilities?.cancelCall === true;
    journal.setActiveOperationProbe?.((id) => this.isOperationActive(id));
    for (const mutation of snapshot.bindingMutations) await journal.applyRuntimeBinding(mutation);
    for (const operation of snapshot.activeOperations) await this.reconcile(operation);
    for (const operation of snapshot.settledOperations) await this.reconcile(operation);
    this.cursor = await events.brokerCursor(this.epoch);
    for (const event of snapshot.replayEvents) await this.event(event);
    await this.peer.request(
      {
        method: 'broker.ack',
        epoch: this.epoch,
        seq: this.cursor,
        bindingSeq: snapshot.bindingMutations.at(-1)?.seq,
        operations: snapshot.settledOperations.map((operation) => operation.requestId),
      },
      { timeoutMs: BROKER_CONTROL_TIMEOUT_MS },
    );
    this._runtimeFailures = [...(snapshot.runtimeFailures ?? [])];
    if (mode === 'initial') {
      for (const binding of snapshot.bindings) this.bindings.push(this.proxy(binding));
    } else {
      this.refreshBindings(snapshot.bindings);
    }
    for (const message of this.attaching!) this.enqueue(message);
    this.attaching = undefined;
    await this.inbox;
  }

  private async decideReplacement(
    snapshot: BrokerAttachment,
    allowInitialShutdown = true,
  ): Promise<boolean> {
    if (!brokerAttachmentIsStale(snapshot, this.hostVersion)) {
      this.replacement.clear();
      return true;
    }
    this.replacement.markStale();
    if (!allowInitialShutdown || this.active.size > 0) {
      if (this.active.size > 0) this.replacement.noteDeferred('active_operations');
      else this.replacement.notifyBusy();
      return true;
    }
    try {
      await this.peer.request(
        { method: 'broker.shutdown', timeoutMs: GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS },
        { timeoutMs: GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS + 3_000 },
      );
      return false;
    } catch (error) {
      if (!(error instanceof PierError && error.code === 'runtime_busy')) throw error;
      this.replacement.notifyBusy();
      return true;
    }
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
    refreshBrokerBindings({
      fresh,
      bindings: this.bindings,
      proxiesByAgent: this.proxiesByAgent,
      observers: this.observers,
      hints: this.hints,
      createProxy: (descriptor) => this.proxy(descriptor),
    });
    this.options.onBindingsChanged?.(this.bindings, this._runtimeFailures);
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
      await this.request(
        { method: 'broker.syncHost', host: await this.snapshot() },
        true,
        BROKER_CONTROL_TIMEOUT_MS,
      );
    }
    if (this.peer.isClosed) await this.waitForReady(true);
    const context = writeMethods.has(method) ? brokerOperationScope.getStore() : undefined;
    const { call, operationId, signal, cancelId } = buildBrokerCall({
      binding,
      method,
      args,
      context,
      journal,
      servers,
    });
    if (signal?.aborted) {
      throw signal.reason ?? new PierError('aborted', '运行时调用已取消。', 499);
    }
    const useRemoteCancel = Boolean(signal && cancelId && this.brokerSupportsCancel);
    const wireCall = useRemoteCancel ? call : { ...call, cancelId: undefined };
    if (operationId && context) {
      this.active.add(operationId);
      this.local.add(operationId);
      context.onSettled = (persisted = true) => this.acknowledge(operationId, persisted);
    }
    try {
      if (!signal) {
        return await this.request<BrokerCallResult>(
          { method: 'broker.call', call: wireCall },
          false,
        );
      }
      const onAbort = () => {
        // B5: Only transmit `broker.cancel` when the attached broker negotiated `cancelCall`.
        if (useRemoteCancel && cancelId && !this.peer.isClosed) {
          this.peer.send({ method: 'broker.cancel', cancelId });
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        // E4: Bind `signal` directly into `BrokerPeer.request` so local pending entries are
        // cleaned up immediately on cancel and late replies are safely ignored.
        return await this.request<BrokerCallResult>(
          { method: 'broker.call', call: wireCall },
          false,
          undefined,
          signal,
        );
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    } finally {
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

const MAX_CONNECT_REPLACEMENT_ATTEMPTS = 3;

export async function connectRuntimeBroker(
  entryScript: string,
  options: RuntimeBrokerClientOptions,
) {
  const relaunch = options.relaunch ?? (() => openOrLaunchBrokerSocket(entryScript, options));
  let socket = await openBrokerSocket(options.stateDir);
  for (let attempt = 1; attempt <= MAX_CONNECT_REPLACEMENT_ATTEMPTS; attempt += 1) {
    socket ??= await openOrLaunchBrokerSocket(entryScript, options);
    const client = new RuntimeBrokerClient(socket, { ...options, relaunch });
    try {
      if (await client.attach(attempt < MAX_CONNECT_REPLACEMENT_ATTEMPTS)) return client;
    } catch (error) {
      await client.detachForShutdown();
      throw error;
    }
    await client.detachForShutdown();
    socket = undefined;
  }
  throw new PierError('runtime_unavailable', '运行时托管进程连接重试超过上限。', 503);
}
