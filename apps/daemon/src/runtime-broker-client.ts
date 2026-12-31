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
  BROKER_READ_IMAGE_TIMEOUT_MS,
  BrokerDetachedError,
  BrokerPeer,
  brokerOperationScope,
  DEFAULT_STATUS_PROBE_TIMEOUT_MS,
  GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS,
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
  type BrokerReplayPageResult,
  type BrokerRequest,
  type BrokerRuntimeFailure,
  type BrokerStatus,
} from './runtime-broker-protocol.ts';
import { createBrokerControl, type RuntimeBrokerControl } from './runtime-broker-control.ts';
import {
  BrokerEventAckTracker,
  connectRuntimeBrokerWithRetry,
  decideBrokerReplacement,
  dispatchBrokerCallWithCancel,
  dispatchBrokerNotification,
  syncBrokerReplacementState,
} from './runtime-broker-ack.ts';
import {
  applyBrokerAttachmentWithReplay,
  BrokerChunkAssembler,
  buildPaginatedBrokerAttachRequest,
  resolveBrokerNotification,
} from './runtime-broker-replay.ts';
import {
  applyBrokerEvent,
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
  private readonly observers = new Map<string, (change: NativeChange) => void | Promise<void>>();
  private readonly hints = new Map<string, NativeChange[]>();
  private readonly releases = new Map<string, NonNullable<ResolvedProvider['release']>>();
  private readonly reconnectListeners = new Set<() => void>();
  private readonly ackTracker = new BrokerEventAckTracker();
  private readonly chunkAssembler = new BrokerChunkAssembler();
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
        acquireHandoff: () => this.handoff.acquire(),
        onReconnected: () => this.handleReconnected(),
        onAttemptFailed: (error, nextDelayMs) => {
          console.error(
            `[ai-pier] broker reconnect failed (retry in ${nextDelayMs}ms):`,
            error instanceof Error ? error.message : String(error),
          );
        },
      },
      { baseDelayMs: options.reconnectBaseDelayMs, maxDelayMs: options.reconnectMaxDelayMs },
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
          releaseReplacementHandoff = this.handoff.acquire();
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
      agents: () => this.bindings.map((b) => b.adapter.agent),
      isDetaching: () => this.detaching,
      isPeerClosed: () => this.peer.isClosed,
      hasActiveOperations: () => this.active.size > 0,
      activeOperationCount: () => this.active.size,
      isReplacementPending: () => this.replacement.pending,
      waitForHandoff: () => this.waitForReady(false),
      acquireHandoff: () => this.handoff.acquire(),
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
      requestShutdown: (opts) =>
        this.peer.request<{ stopped?: boolean; pid?: number }>(
          { method: 'broker.shutdown', ...opts },
          { timeoutMs: (opts.timeoutMs ?? GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS) + 3_000 },
        ),
      relaunchSocket: () => this.relaunchSocket(),
      adoptSocket: (nextSocket) => this.adoptSocket(nextSocket),
      markConnected: () => this.reconnect.markConnected(),
      onReconnected: () => this.handleReconnected(),
      onReloadFinished: () => this.reconnect.onReplacementFinished(this.peer.isClosed),
      onBusyRejected: () => {
        if (!this.active.size) this.replacement.notifyBusy();
      },
      subscribeReconnected: (listener) => {
        this.reconnectListeners.add(listener);
        return () => void this.reconnectListeners.delete(listener);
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

  get runtimeFailures(): readonly BrokerRuntimeFailure[] {
    return this._runtimeFailures;
  }

  isOperationActive(requestId: string) {
    return this.active.has(requestId);
  }

  private bindPeer(socket: Socket): BrokerPeer {
    const peer = new BrokerPeer(socket, (message) => this.handleMessage(message));
    socket.on('close', () => this.handleSocketClose(peer));
    return peer;
  }

  private handleSocketClose(closedPeer: BrokerPeer): void {
    if (closedPeer !== this.peer) return;
    this.active.clear();
    this.local.clear();
    void this.releaseProviders();
    if (
      this.detaching ||
      !this.attached ||
      this.replacement.isRunning ||
      this.manualReloading ||
      !this.options.relaunch
    ) {
      return;
    }
    this.reconnect.markDisconnected({ immediate: true });
  }

  private handleReconnected(): void {
    if (this.detaching) return;
    const req = this.options.events.requestCatalog;
    if (typeof req === 'function')
      void Promise.resolve(req.call(this.options.events)).catch(() => undefined);
    for (const listener of [...this.reconnectListeners]) {
      try {
        listener();
      } catch {
        // Isolate listener failures during reconnect fanout.
      }
    }
  }

  private async releaseProviders(): Promise<void> {
    if (!this.releases.size) return;
    const pending = [...this.releases.values()];
    this.releases.clear();
    await Promise.allSettled(pending.map((release) => release()));
  }

  private async handleMessage(message: BrokerMessage): Promise<unknown> {
    if (message.method.startsWith('host.providers.')) {
      return dispatchBrokerHostCall(
        message as BrokerHostRequest,
        this.options.providers,
        this.releases,
      );
    }
    if (message.method.startsWith('broker.')) {
      const notification = message as BrokerNotification;
      if (this.attaching) this.attaching.push(notification);
      else return this.enqueue(notification);
      return;
    }
    throw new PierError('invalid_request', '无效的托管通知。', 400);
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

  private async waitForReady(allowReconnect = true): Promise<void> {
    if (this.detaching) throw new BrokerDetachedError();
    if (allowReconnect) {
      if (this.reconnect.isDisconnected) void this.reconnect.ensureConnected();
      else if (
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

  private async releaseTransient(requestId: string, claimToken?: string) {
    if (claimToken) await this.options.journal.releaseTransientClaim?.(requestId, claimToken);
    this.active.delete(requestId);
    this.replacement.onActiveDrained();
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
    this.cursor = await applyBrokerEvent({
      event,
      epoch: this.epoch,
      cursor: this.cursor,
      events: this.options.events,
      observers: this.observers,
      hints: this.hints,
    });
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
    this.inbox = this.inbox.then(async () => {
      if (this.detaching) return;
      try {
        const resolved = resolveBrokerNotification(
          message,
          this.chunkAssembler,
          this.ackTracker.ackedSeq,
        );
        if (!resolved) return;
        await dispatchBrokerNotification(resolved, {
          epoch: this.epoch,
          ackTracker: this.ackTracker,
          isLocalOperation: (id) => this.local.has(id),
          applyBinding: (mutation) => this.options.journal.applyRuntimeBinding(mutation),
          applyEvent: (event) => this.event(event),
          reconcileOperation: (operation) => this.reconcile(operation),
          acknowledgeOperation: (id) => this.acknowledge(id),
          releaseTransient: (id, claimToken) => this.releaseTransient(id, claimToken),
          syncCapabilities: (agent, capabilities) =>
            this.proxiesByAgent.get(agent)?.syncCapabilities(capabilities),
          sendAck: (ack) => this.peer.send({ method: 'broker.ack', ...ack }),
        });
      } catch (error) {
        console.error(
          `[ai-pier] broker notification failed (${message.method}):`,
          error instanceof Error ? error.message : String(error),
        );
      }
    });
    return this.inbox;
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
    const req = buildPaginatedBrokerAttachRequest(await this.snapshot(), this.hostVersion);
    return this.peer.request<BrokerAttachment>(req, { timeoutMs: BROKER_ATTACH_TIMEOUT_MS });
  }

  private async applySnapshot(
    snapshot: BrokerAttachment,
    mode: 'initial' | 'refresh',
  ): Promise<void> {
    this.epoch = snapshot.epoch;
    this.brokerSupportsCancel = snapshot.capabilities?.cancelCall === true;
    this.cursor = await applyBrokerAttachmentWithReplay({
      snapshot,
      journal: this.options.journal,
      events: this.options.events,
      ackTracker: this.ackTracker,
      chunkAssembler: this.chunkAssembler,
      isDetaching: () => this.detaching,
      setCursor: (c) => (this.cursor = c),
      isOperationActive: (id) => this.isOperationActive(id),
      reconcile: (op) => this.reconcile(op),
      releaseTransient: (id, token) => this.releaseTransient(id, token),
      applyEvent: (event) => this.event(event),
      onMoreBindings: (more) => snapshot.bindings.push(...more),
      requestReplayPage: (req, timeoutMs) =>
        this.peer.request<BrokerReplayPageResult>(
          { method: 'broker.replay', ...req },
          { timeoutMs },
        ),
      sendAttachAck: (ack, timeoutMs = BROKER_CONTROL_TIMEOUT_MS) =>
        this.peer.request({ method: 'broker.ack', ...ack }, { timeoutMs }),
    });
    this._runtimeFailures = [...(snapshot.runtimeFailures ?? [])];
    if (mode === 'initial') {
      for (const binding of snapshot.bindings) this.bindings.push(this.proxy(binding));
    } else this.refreshBindings(snapshot.bindings);
    for (const message of this.attaching!) this.enqueue(message);
    this.attaching = undefined;
    await this.inbox;
  }

  private decideReplacement(
    snapshot: BrokerAttachment,
    allowInitialShutdown = true,
  ): Promise<boolean> {
    return decideBrokerReplacement({
      snapshot,
      hostVersion: this.hostVersion,
      allowInitialShutdown,
      activeCount: this.active.size,
      clearReplacement: () => this.replacement.clear(),
      markStale: () => this.replacement.markStale(),
      noteDeferred: (reason) => this.replacement.noteDeferred(reason),
      notifyBusy: () => this.replacement.notifyBusy(),
      requestShutdown: (timeoutMs) =>
        this.peer.request(
          { method: 'broker.shutdown', timeoutMs },
          { timeoutMs: timeoutMs + 3_000 },
        ),
    });
  }

  private async adoptSocket(socket: Socket): Promise<void> {
    const nextPeer = this.bindPeer(socket);
    this.attaching = [];
    this.peer = nextPeer;
    try {
      const snapshot = await this.requestAttach();
      await this.applySnapshot(snapshot, 'refresh');
      syncBrokerReplacementState({
        snapshot,
        hostVersion: this.hostVersion,
        activeCount: this.active.size,
        clear: () => this.replacement.clear(),
        markStale: () => this.replacement.markStale(),
        notifyBusy: () => this.replacement.notifyBusy(),
      });
    } catch (error) {
      this.attaching = undefined;
      nextPeer.disconnect(error instanceof Error ? error : undefined);
      throw error;
    }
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
      return await dispatchBrokerCallWithCancel({
        wireCall,
        signal,
        useRemoteCancel,
        cancelId,
        sendCancel: (id) => {
          if (!this.peer.isClosed) this.peer.send({ method: 'broker.cancel', cancelId: id });
        },
        sendCall: (nextCall, abortSignal) =>
          this.request<BrokerCallResult>(
            { method: 'broker.call', call: nextCall },
            false,
            method === 'readImage' ? BROKER_READ_IMAGE_TIMEOUT_MS : undefined,
            abortSignal,
          ),
      });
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

export async function connectRuntimeBroker(
  entryScript: string,
  options: RuntimeBrokerClientOptions,
) {
  const relaunch = options.relaunch ?? (() => openOrLaunchBrokerSocket(entryScript, options));
  return connectRuntimeBrokerWithRetry({
    maxAttempts: 3,
    openExisting: () => openBrokerSocket(options.stateDir),
    relaunch,
    createClient: (socket) => new RuntimeBrokerClient(socket, { ...options, relaunch }),
  });
}
