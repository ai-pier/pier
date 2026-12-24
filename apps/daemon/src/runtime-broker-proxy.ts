import { randomUUID } from 'node:crypto';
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
import type { ProviderStore } from './provider-store.ts';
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
  type BrokerExpectedRuntime,
  type BrokerHost,
  type BrokerHostRequest,
  type BrokerMethod,
} from './runtime-broker-protocol.ts';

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
        host.observers.delete(agent);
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

export function buildBrokerCall(params: {
  binding: BrokerBinding;
  method: BrokerMethod;
  args: unknown[];
  context?: BrokerDispatchContext;
  journal: JournalStorage;
  servers: SessionMcpProvider['servers'];
}): { call: BrokerCall; operationId?: string } {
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
  return { call, operationId };
}

export async function buildBrokerHostSnapshot(params: {
  journal: JournalStorage;
  providers: ProviderStore;
  env?: NodeJS.ProcessEnv;
  expectedRuntimes?: BrokerExpectedRuntime[];
}): Promise<{ host: BrokerHost; profilesJson: string }> {
  const { journal, providers, env, expectedRuntimes } = params;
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
      ...(expectedRuntimes && { expectedRuntimes }),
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
