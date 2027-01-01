import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import {
  providerWireApis,
  type Adapter,
  type NativeChange,
  type ProviderWireApi,
  type ResolvedProvider,
  type SessionMcpProvider,
  type SessionMcpScope,
} from '@ai-pier/core';
import { currentSessionMcpScope, runtimeSourcePrefix, type Binding } from '@ai-pier/core/service';
import { primeMessageDigest } from './mark-baseline-cache.ts';
import type { ProviderStore } from './provider-store.ts';
import { resolveRuntimeEntriesResilient, splitRuntimeEntries } from './runtimes.ts';
import type { JournalStorage } from './storage/types.ts';
import {
  adapterMethods,
  brokerRuntimeEnv,
  brokerRuntimeEnvDigest,
  decodeBrokerImage,
  deserializePierError,
  type BrokerBinding,
  type BrokerCall,
  type BrokerCallResult,
  type BrokerDispatchContext,
  type BrokerEventEnvelope,
  type BrokerExpectedRuntime,
  type BrokerHost,
  type BrokerHostRequest,
  type BrokerMethod,
  type BrokerRuntimeFailure,
} from './runtime-broker-protocol.ts';

import type { Socket } from 'node:net';
import type { EventStorage } from './storage/event-types.ts';
import { StreamOrderError } from './storage/stream-order.ts';

export interface RuntimeBrokerClientOptions {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  journal: JournalStorage;
  events: EventStorage;
  providers: ProviderStore;
  servers: SessionMcpProvider['servers'];
  expectedRuntimes?: BrokerExpectedRuntime[];
  /** Dynamically resolve current on-disk runtime fingerprints on every attach/sync. */
  resolveExpectedRuntimes?: () => Promise<BrokerExpectedRuntime[] | undefined>;
  /** Notified whenever broker reload/reconnect adds, updates, or removes bindings or load failures. */
  onBindingsChanged?: (
    bindings: readonly Binding[],
    runtimeFailures: readonly BrokerRuntimeFailure[],
  ) => void;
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

/** Reference-counted async barrier shared across broker replacement, reload, and reconnect. */
export class BrokerHandoffBarrier {
  private count = 0;
  private gate: Promise<void> = Promise.resolve();
  private releaseCurrent?: () => void;

  acquire(): () => void {
    if (this.count === 0) {
      this.gate = new Promise<void>((resolve) => {
        this.releaseCurrent = resolve;
      });
    }
    this.count += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.count = Math.max(0, this.count - 1);
      if (this.count === 0) {
        this.releaseCurrent?.();
        this.releaseCurrent = undefined;
      }
    };
  }

  async wait(isDetaching: () => boolean, onDetached: () => Error): Promise<void> {
    for (;;) {
      if (isDetaching()) throw onDetached();
      const current = this.gate;
      await current;
      if (isDetaching()) throw onDetached();
      if (current === this.gate) return;
    }
  }
}

export interface BrokerProxyEntry {
  descriptor: BrokerBinding;
  syncCapabilities: (caps: Pick<BrokerBinding, 'adapter' | 'methods'>) => void;
}

export interface BrokerProxyHost {
  call: (
    binding: BrokerBinding,
    method: BrokerMethod,
    args: unknown[],
  ) => Promise<BrokerCallResult>;
  observers: Map<string, (change: NativeChange) => void>;
  hints: Map<string, NativeChange[]>;
}

/**
 * Create a live Adapter/Binding proxy backed by RuntimeBrokerClient. Mutating
 * `descriptor` and invoking `syncCapabilities` refreshes the proxy in place
 * across broker replacements and automatic reconnects without breaking callers
 * that already hold the Binding reference.
 */
export function createBrokerProxy(
  descriptor: BrokerBinding,
  host: BrokerProxyHost,
): { binding: Binding; entry: BrokerProxyEntry } {
  const { adapter: capabilities, methods, mcpSources: _mcpSources, ...binding } = descriptor;
  const { agent } = capabilities;
  const metadata = new Map<string, NonNullable<BrokerCallResult['bindings']>[number]>();
  const adapter = {
    ...capabilities,
    pierMcpAccess: (nativeId: string) => metadata.get(nativeId)?.access,
    sessionProvider: (nativeId: string) => metadata.get(nativeId)?.provider,
    observe: async (listener: (change: NativeChange) => void) => {
      host.observers.set(agent, listener);
      for (const hint of host.hints.get(agent) ?? []) listener(hint);
      host.hints.delete(agent);
      return () => {
        if (host.observers.get(agent) === listener) {
          host.observers.delete(agent);
        }
      };
    },
  } as Adapter;

  const attachMethod = (method: BrokerMethod) => {
    Object.assign(adapter, {
      [method]: async (...args: unknown[]) => {
        const result = await host.call(descriptor, method, args);
        if (result.capabilities) syncCapabilities(result.capabilities);
        for (const item of result.bindings ?? []) metadata.set(item.nativeId, item);
        if (method === 'list' && typeof args[0] === 'function')
          for (const issue of result.issues ?? []) args[0](deserializePierError(issue));
        if (
          (method === 'readObserved' || method === 'read') &&
          Array.isArray(result.messageDigests) &&
          result.messageDigests.length > 0
        ) {
          const messages =
            method === 'readObserved'
              ? (result.value as { detail?: { messages?: unknown[] } } | null | undefined)?.detail
                  ?.messages
              : (result.value as { messages?: unknown[] } | null | undefined)?.messages;
          if (Array.isArray(messages) && messages.length === result.messageDigests.length) {
            for (let i = 0; i < messages.length; i += 1) {
              const digest = result.messageDigests[i];
              if (typeof digest === 'string') primeMessageDigest(messages[i], digest);
            }
          }
        }
        return method === 'readImage' ? decodeBrokerImage(result.value as string) : result.value;
      },
    });
  };

  const syncCapabilities = (caps: Pick<BrokerBinding, 'adapter' | 'methods'>) => {
    Object.assign(adapter, caps.adapter);
    if (caps.adapter.boundCwd === undefined) {
      delete (adapter as { boundCwd?: string }).boundCwd;
    }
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
  return {
    binding: { ...binding, adapter },
    entry: { descriptor, syncCapabilities },
  };
}

export function refreshBrokerBindings(params: {
  fresh: readonly BrokerBinding[];
  bindings: Binding[];
  proxiesByAgent: Map<string, BrokerProxyEntry>;
  observers?: Map<string, (change: NativeChange) => void>;
  hints?: Map<string, NativeChange[]>;
  createProxy: (descriptor: BrokerBinding) => Binding;
}): void {
  const { fresh, bindings, proxiesByAgent, observers, hints, createProxy } = params;
  const activeAgents = new Set(fresh.map((descriptor) => descriptor.adapter.agent));
  for (let i = bindings.length - 1; i >= 0; i -= 1) {
    const agent = bindings[i]!.adapter.agent;
    if (!activeAgents.has(agent)) {
      bindings.splice(i, 1);
      proxiesByAgent.delete(agent);
      observers?.delete(agent);
      hints?.delete(agent);
    }
  }
  for (const descriptor of fresh) {
    const entry = proxiesByAgent.get(descriptor.adapter.agent);
    if (!entry) {
      bindings.push(createProxy(descriptor));
      continue;
    }
    entry.syncCapabilities({ adapter: descriptor.adapter, methods: descriptor.methods });
    Object.assign(entry.descriptor, descriptor);
    const existing = bindings.find((b) => b.adapter.agent === descriptor.adapter.agent);
    if (existing) {
      existing.source = descriptor.source;
      existing.label = descriptor.label;
      existing.identityNamespace = descriptor.identityNamespace;
    }
  }
}

export function buildBrokerCall(params: {
  binding: BrokerBinding;
  method: BrokerMethod;
  args: unknown[];
  context?: BrokerDispatchContext;
  journal: JournalStorage;
  servers: SessionMcpProvider['servers'];
}): { call: BrokerCall; operationId?: string; signal?: AbortSignal; cancelId?: string } {
  const { binding, method, args, context, journal, servers } = params;
  const { agent } = binding.adapter;
  const options = args[method === 'fork' ? 1 : 4] as { requestId?: string } | undefined;
  const operationId =
    context?.requestId ?? (method === 'answerQuestion' ? String(args[2]) : options?.requestId);
  let scope: SessionMcpScope | undefined = currentSessionMcpScope();
  if (!scope && (method === 'create' || method === 'fork')) scope = { requestId: operationId };
  else if (!scope && typeof args[0] === 'string' && method !== 'createModels') {
    const prefix = runtimeSourcePrefix(binding.identityNamespace ?? agent, binding.source);
    scope = { nativeId: args[0], sessionId: prefix + '.' + args[0] };
  }
  let signal: AbortSignal | undefined;
  let cancelId: string | undefined;
  let wireArgs = args;
  if (method === 'readQuota' && args[0] && typeof args[0] === 'object') {
    const rawOpts = args[0] as Record<string, unknown>;
    if (rawOpts.signal instanceof AbortSignal) {
      signal = rawOpts.signal;
      cancelId = randomUUID();
    }
    wireArgs = [{ ...rawOpts, signal: undefined }];
  }
  const call: BrokerCall = {
    agent,
    args: wireArgs,
    method,
    operationId,
    ...(context?.claimToken ? { claimToken: context.claimToken } : {}),
    ...(cancelId && { cancelId }),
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
  return { call, operationId, signal, cancelId };
}

/**
 * Re-read current on-disk broker runtime fingerprints so broker reloads and
 * reconnects compare against live `runtimes.json` + package bytes rather than a
 * frozen daemon-startup snapshot.
 */
export async function resolveCurrentBrokerExpectedRuntimes(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BrokerExpectedRuntime[]> {
  const resolved = await resolveRuntimeEntriesResilient(stateDir, env, { bypassModuleCache: true });
  const { broker } = splitRuntimeEntries(resolved.entries);
  const expected: BrokerExpectedRuntime[] = [];
  for (const entry of broker) {
    try {
      const info = statSync(entry.module);
      expected.push({
        id: entry.identity.id,
        module: entry.module,
        mtimeMs: info.mtimeMs,
        size: info.size,
        optionsJson: JSON.stringify(entry.options ?? {}),
      });
    } catch {
      /* Broken entry was already surfaced by runtime management; skip without wedging attach. */
    }
  }
  return expected;
}

export async function buildBrokerHostSnapshot(params: {
  journal: JournalStorage;
  providers: ProviderStore;
  env?: NodeJS.ProcessEnv;
  expectedRuntimes?: BrokerExpectedRuntime[];
  resolveExpectedRuntimes?: () => Promise<BrokerExpectedRuntime[] | undefined>;
}): Promise<{ host: BrokerHost; profilesJson: string }> {
  const { journal, providers, env, expectedRuntimes, resolveExpectedRuntimes } = params;
  const resolvedExpectedRuntimes = resolveExpectedRuntimes
    ? await resolveExpectedRuntimes()
    : expectedRuntimes;
  const providerProfiles = await providers.listAsync();
  const profilesJson = JSON.stringify(providerProfiles);
  const compatibleProviders = Object.fromEntries(
    providerWireApis.map((api) => [
      api,
      providerProfiles
        .filter(
          (p) =>
            p.mode === 'native' ||
            (p.wireApi !== undefined &&
              (p.wireApi === api || providers.canServeWireApi?.(p.wireApi, api) === true)),
        )
        .map((p) => p.id),
    ]),
  ) as Record<ProviderWireApi, string[]>;
  const hostEnv = env ?? process.env;
  return {
    profilesJson,
    host: {
      ...(await journal.runtimeBindings()),
      providerProfiles,
      compatibleProviders,
      runtimeEnv: brokerRuntimeEnv(hostEnv),
      runtimeEnvDigest: brokerRuntimeEnvDigest(hostEnv),
      ...(resolvedExpectedRuntimes && { expectedRuntimes: resolvedExpectedRuntimes }),
    },
  };
}

export async function dispatchBrokerHostCall(
  message: BrokerHostRequest,
  providers: ProviderStore,
  releases: Map<string, NonNullable<ResolvedProvider['release']>>,
) {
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
      releases.set(releaseId, release);
      return { ...resolved, releaseId };
    }
    case 'host.providers.release': {
      const release = releases.get(message.releaseId);
      releases.delete(message.releaseId);
      await release?.();
      return;
    }
  }
}

/**
 * Tracks `NativeChange` objects whose durable `transition`/`history` writes have
 * already been awaited in `applyBrokerEvent`, so `NativeObserver` does not repeat
 * the same DB write asynchronously while still updating live hints and scheduling.
 */
export const persistedBrokerChanges = new WeakSet<NativeChange>();

export async function applyBrokerEvent(params: {
  event: BrokerEventEnvelope;
  epoch: string;
  cursor: number;
  events: EventStorage;
  observers: Map<string, (change: NativeChange) => void | Promise<void>>;
  hints: Map<string, NativeChange[]>;
}): Promise<number> {
  const { event, epoch, cursor, events, observers, hints } = params;
  if (event.epoch !== epoch) throw new Error('托管事件来自其他进程。');
  if (event.seq <= cursor) return cursor;
  if (event.type === 'stream_update') {
    try {
      await events.applyBrokerStream(epoch, event.seq, event.session, event.request, event.update);
    } catch (error) {
      if (!(error instanceof StreamOrderError)) throw error;
      console.warn(
        'pier.broker.stream_order_rejected',
        JSON.stringify({
          agent: event.session.agent,
          session: event.session.id,
          operationId: event.request,
          seq: event.seq,
          update: event.update.type,
          code: error.reason,
          state: error.state,
        }),
      );
      await events.advanceBrokerCursor(epoch, event.seq);
    }
  } else {
    // Persist durable transition/history facts BEFORE invoking observers or advancing
    // the replay cursor so a storage failure blocks cumulative ACK advancement.
    const { change } = event;
    if (change.transition) {
      await events.queueNative(event.sessionId, change.transition);
    }
    const turnId = change.changedTurn ?? change.transition?.turnId;
    if (change.historyRewritten) {
      await events.queueHistory(event.sessionId, '');
    } else if (turnId) {
      await events.queueHistory(event.sessionId, turnId);
    }
    persistedBrokerChanges.add(change);

    const listener = observers.get(event.agent);
    if (listener) {
      await listener(change);
    } else {
      const list = hints.get(event.agent) ?? [];
      list.push(change);
      hints.set(event.agent, list);
    }
    await events.advanceBrokerCursor(epoch, event.seq);
  }
  return event.seq;
}
