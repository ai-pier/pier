import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  fstatSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { text } from 'node:stream/consumers';
import { LRUCache } from 'lru-cache';
import {
  nativeIdPattern,
  PierError,
  resolveAdapterBoundCwd,
  type Adapter,
  type LocalQuotaScope,
  type NativeSession,
  type NativeStreamUpdate,
  type Receipt,
  type ResolvedProvider,
  type SessionMcpProvider,
  type SessionProviderResolver,
} from '@ai-pier/core';
import { runtimeSourcePrefix, type Binding } from '@ai-pier/core/service';
import { prepareDaemonDirectory } from './daemon-control.ts';
import { QuotaStore } from './quota-store.ts';
import { subscribeRuntimeBrokerDiagnostics } from './runtime-broker-diagnostics.ts';
import {
  resolveRuntimeEntriesResilient,
  splitRuntimeEntries,
  type ResolvedRuntimeEntry,
} from './runtimes.ts';
import { readBrokerProcessIdentity } from './runtime-broker-identity.ts';
import {
  captureBrokerEndpointIdentity,
  cleanupOwnedBrokerFiles,
  createBrokerOrphanState,
  DEFAULT_ORPHAN_IN_FLIGHT_MAX_WAIT_MS,
  isBrokerEndpointOrphaned,
  resetBrokerOrphanState,
  resolveOrphanCheckIntervalMs,
  shouldPreserveBrokerSocketOnClose,
  type BrokerEndpointIdentity,
  type BrokerOrphanReason,
} from './runtime-broker-orphan.ts';
import {
  closeHostedAdaptersBounded,
  loadBrokerRuntimeEntryResilient,
  writeFileAtomic,
} from './runtime-broker-server-helpers.ts';
import {
  isTransientPreDeliveryJournalError,
  normalizeSendFailure,
} from './storage/journal-logic.ts';
import { reportSendFailureDiagnostic } from './storage/send-failure-diagnostics.ts';
import { explicitSessionProvider } from './storage/session-provider-provenance.ts';
import {
  buildReloadRequiredError,
  buildRuntimeBusyError,
  probeBrokerStatus,
  type InFlightOperationMeta,
} from './runtime-broker-status.ts';
import {
  adapterMethods,
  BrokerPeer,
  brokerRuntimeEnv,
  brokerRuntimeEnvDigest,
  brokerRuntimeEnvKeys,
  DEFAULT_BROKER_REPLAY_BATCH_BYTES,
  DEFAULT_STATUS_PROBE_TIMEOUT_MS,
  encodeBrokerImage,
  GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS,
  runtimeBrokerCommand,
  runtimeBrokerPaths,
  runtimeBrokerProtocolVersion,
  readRuntimeBrokerVersion,
  runtimeFingerprintDrifted,
  serializePierError,
  writeMethods,
  type BrokerBinding,
  type BrokerBindingMutation,
  type BrokerCall,
  type BrokerCallResult,
  type BrokerEventEnvelope,
  type BrokerExpectedRuntime,
  type BrokerHost,
  type BrokerOperationRecord,
  type BrokerRuntimeFailure,
  type BrokerStatus,
  type RuntimeFingerprint,
} from './runtime-broker-protocol.ts';
import { DEFAULT_MAX_IPC_FRAME_BYTES } from './runtime-broker-peer.ts';

type Options = {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  version?: string;
  orphanCheckIntervalMs?: number;
  orphanInFlightMaxWaitMs?: number;
  maxFrameBytes?: number;
  replayBatchMaxBytes?: number;
};
type Hosted = {
  agent: string;
  binding: Binding;
  descriptor: BrokerBinding;
  syncedCapabilities?: string;
  prefix: string;
  fingerprint: RuntimeFingerprint;
  writeTouched: boolean;
  managedSessions: Set<string>;
  reachable: boolean;
  createBlocked: boolean;
  unobserve?: () => void;
  observing?: Promise<void>;
};

function fingerprint(
  entry: ResolvedRuntimeEntry,
  runtimeEnv: Record<string, string>,
  runtimeEnvDigest: string,
): RuntimeFingerprint {
  const { mtimeMs, size } = statSync(entry.module);
  return {
    module: entry.module,
    mtimeMs,
    size,
    optionsJson: JSON.stringify(entry.options ?? {}),
    runtimeEnvJson: JSON.stringify(runtimeEnv),
    runtimeEnvDigest,
  };
}

function capabilitiesKey(descriptor: BrokerBinding) {
  return JSON.stringify({ adapter: descriptor.adapter, methods: descriptor.methods });
}

function describe(
  { source, label, identityNamespace, adapter }: Binding,
  mcpSources: string[],
): BrokerBinding {
  const {
    agent,
    quotaCapabilities,
    supportsTurnDelivery,
    inputIdentityCapability,
    supportsDisallowedTools,
    supportedWireApis,
    forkRequiresPrompt,
    supportsImageInput,
  } = adapter;
  const legacy = adapter as Adapter & { supportsDialogueMcp?: boolean };
  const boundCwd = resolveAdapterBoundCwd(adapter);
  return {
    source,
    label,
    identityNamespace,
    mcpSources,
    adapter: {
      agent,
      quotaCapabilities,
      supportsTurnDelivery,
      ...(inputIdentityCapability && { inputIdentityCapability }),
      supportsDisallowedTools,
      supportedWireApis,
      forkRequiresPrompt,
      supportsImageInput,
      supportsPierMcp: adapter.supportsPierMcp ?? legacy.supportsDialogueMcp,
      ...(boundCwd && { boundCwd }),
    },
    methods: adapterMethods.filter((name) => typeof adapter[name] === 'function'),
  };
}

import { isDurableBrokerEvent } from './runtime-broker-ack.ts';
import { eventBuffer } from './runtime-broker-event-buffer.ts';
import {
  buildBoundedBrokerAttach,
  buildBoundedBrokerReplayPage,
  sendBrokerLiveEvent,
  type PendingAttachState,
} from './runtime-broker-replay.ts';
import { computeMessageDigest } from './mark-baseline-cache.ts';
export { eventBuffer } from './runtime-broker-event-buffer.ts';

/**
 * Idempotency window for write operations the hosted peer has acknowledged.
 * Bounded so a long-lived broker cannot retain every operation id forever.
 */
const ACKNOWLEDGED_OPERATION_LIMIT = 8192;

async function startBroker({
  stateDir,
  env = process.env,
  version,
  orphanCheckIntervalMs,
  orphanInFlightMaxWaitMs,
  maxFrameBytes,
  replayBatchMaxBytes,
}: Options) {
  prepareDaemonDirectory(stateDir);
  const brokerVersion = version?.trim() || readRuntimeBrokerVersion();
  const paths = runtimeBrokerPaths(stateDir);
  const control = new DatabaseSync(paths.lockFile, { timeout: 0 });
  try {
    control.exec('BEGIN IMMEDIATE');
  } catch (error) {
    control.close();
    throw error;
  }

  const epoch = randomUUID();
  const processStarted = readBrokerProcessIdentity(process.pid)?.started;
  const meta = {
    pid: process.pid,
    epoch,
    socketPath: paths.socketPath,
    startedAt: new Date().toISOString(),
    brokerVersion,
    stateDir,
    ...(processStarted ? { processStarted } : {}),
  };
  const log = (event: string, extra?: Record<string, unknown>) =>
    appendFileSync(
      paths.logFile,
      JSON.stringify(
        extra ? { ...meta, at: new Date().toISOString(), event, ...extra } : { ...meta, event },
      ) + '\n',
      { mode: 0o600 },
    );
  const unsubscribeDiagnostics = subscribeRuntimeBrokerDiagnostics((channelName, fields) => {
    log('native_diagnostic', { channel: channelName, ...fields });
  });
  const hosted = new Map<string, Hosted>();
  const failedRuntimes = new Map<
    string,
    { failure: BrokerRuntimeFailure; fingerprint: RuntimeFingerprint }
  >();
  let resolveFailures: BrokerRuntimeFailure[] = [];
  const currentRuntimeFailures = (): BrokerRuntimeFailure[] => {
    const out: BrokerRuntimeFailure[] = [];
    const seen = new Set<string>();
    for (const item of [
      ...resolveFailures,
      ...[...failedRuntimes.values()].map((v) => v.failure),
    ]) {
      const key = item.id ?? item.module;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        ...item,
        error: item.error.slice(0, 500),
      });
    }
    return out;
  };
  const peers = new Set<BrokerPeer>();
  let client: BrokerPeer | undefined;
  let attaching: BrokerPeer | undefined;
  let closing = false;
  let changed = false;
  let hostVersionDrifted = false;
  let hostEnvDrifted = false;
  let idleTimer: NodeJS.Timeout | undefined;
  let orphanTimer: NodeJS.Timeout | undefined;
  let orphanDetectedAt: number | undefined;
  let endpointIdentity: BrokerEndpointIdentity | undefined;
  const orphanState = createBrokerOrphanState();
  const idleMs = Number(env.PIER_RUNTIME_BROKER_IDLE_MS ?? 300000);
  const orphanIntervalMs = resolveOrphanCheckIntervalMs(idleMs, orphanCheckIntervalMs);
  const orphanMaxWaitMs = orphanInFlightMaxWaitMs ?? DEFAULT_ORPHAN_IN_FLIGHT_MAX_WAIT_MS;
  const calls = new AsyncLocalStorage<
    Pick<BrokerCall, 'scope' | 'mcpServers' | 'scopedMcpServers' | 'mcpCeiling'>
  >();
  const effectiveMaxFrameBytes = Math.max(
    1024,
    Math.trunc(maxFrameBytes ?? DEFAULT_MAX_IPC_FRAME_BYTES),
  );
  const effectiveReplayBatchBytes = Math.max(
    256,
    Math.min(
      Math.trunc(replayBatchMaxBytes ?? DEFAULT_BROKER_REPLAY_BATCH_BYTES),
      Math.max(512, Math.floor(effectiveMaxFrameBytes / 2)),
    ),
  );
  const events = eventBuffer({ spoolDir: join(stateDir, 'broker-spool') });
  let seq = 0;
  let durableSeq = 0;
  let durableDispatchBlocked = false;
  let replayInProgress = false;
  let clientSupportsPaginatedReplay = false;
  let clientSupportsChunkedReplay = false;
  let pendingAttachState: PendingAttachState | undefined;
  let bindingSeq = 0;
  const mutations: BrokerBindingMutation[] = [];
  const operations = new Map<string, BrokerOperationRecord>();
  const operationMeta = new Map<string, InFlightOperationMeta>();
  const acknowledged = new LRUCache<string, true>({ max: ACKNOWLEDGED_OPERATION_LIMIT });
  const pendingReleasedOperations = new Map<string, string | undefined>();
  let clientSupportsOperationReleased = false;
  const pending = () => operations.size > 0 || mutations.length > 0 || events.durableCount() > 0;
  const brokerProcessEnvDigest = brokerRuntimeEnvDigest(env);
  let currentRuntimeEnv = brokerRuntimeEnv(env);
  function effectiveEnv(override: Record<string, string>): NodeJS.ProcessEnv {
    const merged: NodeJS.ProcessEnv = { ...env };
    for (const key of brokerRuntimeEnvKeys) {
      if (Object.hasOwn(override, key)) merged[key] = override[key];
      else delete merged[key];
    }
    return merged;
  }
  const quotaStore = new QuotaStore(stateDir);
  let host: BrokerHost;
  let mcpAccess: Map<string, 'read' | 'read-write'>;
  let sessionProviders: Map<string, string>;
  let sessionProviderScopes: Map<string, LocalQuotaScope>;

  function emit(event: BrokerEventEnvelope) {
    const durable = isDurableBrokerEvent(event);
    if (durable) event.durableSeq = ++durableSeq;
    try {
      events.push(event);
    } catch {
      if (durable) durableDispatchBlocked = true;
      try {
        log('event_buffer_spill_failed');
      } finally {
        // Proactively recycle a healthy peer even if logging also fails on ENOSPC.
        if (durable && client && !client.isClosed && !client.socket.destroyed) {
          client.disconnect(
            new PierError(
              'runtime_unavailable',
              '事件缓冲落盘失败，触发受控重连以恢复连续重放。',
              503,
            ),
          );
        }
      }
      return;
    }
    if (durableDispatchBlocked || replayInProgress) return;
    if (client) {
      sendBrokerLiveEvent({
        client,
        event,
        durable,
        supportsChunked: clientSupportsChunkedReplay,
        maxFrameBytes: effectiveMaxFrameBytes,
        chunkMaxBytes: effectiveReplayBatchBytes,
      });
    } else if (event.type === 'native_change' && !event.change.liveText) {
      void scheduleIdle();
    }
  }

  function mirror(mutation: BrokerBindingMutation) {
    const key = mutation.source + '\0' + mutation.nativeId;
    if (mutation.type === 'mcp.remember') mcpAccess.set(key, mutation.access);
    else {
      sessionProviders.set(key, explicitSessionProvider(mutation.providerId));
      if (mutation.scope) sessionProviderScopes.set(key, { ...mutation.scope });
      else sessionProviderScopes.delete(key);
    }
  }
  function syncHost(snapshot: BrokerHost) {
    host = snapshot;
    mcpAccess = new Map(host.mcpAccess);
    sessionProviders = new Map(host.sessionProviders);
    sessionProviderScopes = new Map(
      (host.sessionProviderScopes ?? []).map(([k, v]) => [k, { ...v }]),
    );
    for (const mutation of mutations) mirror(mutation);
  }
  function remember(mutation: BrokerBindingMutation) {
    mirror(mutation);
    mutations.push(mutation);
    client?.send({ method: 'broker.binding', mutation });
  }

  function mcp(source: string): SessionMcpProvider {
    return {
      access: (id) => mcpAccess.get(source + '\0' + id),
      servers(access, provided) {
        const call = calls.getStore();
        const targetNativeId = provided?.nativeId ?? call?.scope?.nativeId;
        if (targetNativeId) {
          const scoped = call?.scopedMcpServers?.[source]?.[targetNativeId]?.[access];
          if (scoped) return scoped;
        }
        const servers = call?.mcpServers?.[source]?.[access];
        if (!servers) throw new PierError('pier_mcp_unavailable', '缺少本次调用的 MCP 授权。', 409);
        return servers;
      },
      remember(nativeId, access, scope) {
        const call = calls.getStore();
        remember({
          seq: ++bindingSeq,
          type: 'mcp.remember',
          source,
          nativeId,
          access: call?.mcpCeiling === 'read' ? 'read' : access,
          scope: call?.scope ?? scope,
        });
      },
    };
  }

  const hostWaiters = new Set<{
    resolve(peer: BrokerPeer): void;
    reject(error: Error): void;
    timer: NodeJS.Timeout;
  }>();
  async function providerHost() {
    // A new host call may start during the handoff. Never retry a call already sent.
    if (closing) throw new PierError('provider_unavailable', '提供商服务已断开。', 503);
    const active = client ?? attaching;
    if (active) return active;
    return new Promise<BrokerPeer>((resolve, reject) => {
      const waiter = {
        resolve(peer: BrokerPeer) {
          clearTimeout(waiter.timer);
          hostWaiters.delete(waiter);
          resolve(peer);
        },
        reject(error: Error) {
          clearTimeout(waiter.timer);
          hostWaiters.delete(waiter);
          reject(error);
        },
        timer: setTimeout(() => {
          hostWaiters.delete(waiter);
          reject(new PierError('provider_unavailable', '等待宿主重连超时。', 503));
        }, 15_000),
      };
      waiter.timer.unref();
      hostWaiters.add(waiter);
    });
  }
  function providers(source: string): SessionProviderResolver {
    return {
      assigned: (id) => sessionProviders.get(source + '\0' + id),
      scope: (id) => {
        const found = sessionProviderScopes.get(source + '\0' + id);
        return found ? { ...found } : undefined;
      },
      remember(nativeId, providerId, scope) {
        remember({
          seq: ++bindingSeq,
          type: 'provider.remember',
          source,
          nativeId,
          providerId,
          ...(scope && { scope }),
        });
      },
      list(filter) {
        return host.providerProfiles.filter(
          (p) =>
            p.mode === 'native' ||
            ((!filter?.agent || !p.agents?.length || p.agents.includes(filter.agent)) &&
              (!filter?.wireApis?.length ||
                filter.wireApis.some((api) => host.compatibleProviders[api].includes(p.id)))),
        );
      },
      models: async (providerId, options) =>
        (await providerHost()).request({ method: 'host.providers.models', providerId, options }),
      async resolve(providerId, wireApis) {
        const peer = await providerHost();
        const { releaseId, ...resolved } = await peer.request<
          ResolvedProvider & { releaseId?: string }
        >({ method: 'host.providers.resolve', providerId, wireApis });
        if (releaseId)
          resolved.release = async () => {
            if (client === peer || attaching === peer)
              await peer.request({ method: 'host.providers.release', releaseId });
          };
        return resolved;
      },
    };
  }

  function startObserving(agent: string, runtime: Hosted) {
    const observe = runtime.binding.adapter.observe;
    if (!observe || runtime.unobserve || runtime.observing || closing) return;
    runtime.observing = Promise.resolve()
      .then(() =>
        observe.call(runtime.binding.adapter, (change) => {
          if (nativeIdPattern.test(change.nativeId))
            emit({
              type: 'native_change',
              epoch,
              seq: ++seq,
              agent,
              sessionId: runtime.prefix + '.' + change.nativeId,
              change,
            });
        }),
      )
      .then(
        (stop) => {
          if (closing) stop?.();
          else runtime.unobserve = stop;
        },
        () => {
          log('observe_failed');
        },
      )
      .finally(() => {
        runtime.observing = undefined;
      });
  }

  async function load(
    attachRuntimeEnv?: Record<string, string>,
    expectedRuntimes?: BrokerExpectedRuntime[],
    attachRuntimeEnvDigest?: string,
  ) {
    if (attachRuntimeEnv !== undefined) currentRuntimeEnv = { ...attachRuntimeEnv };
    const targetEnvDigest = attachRuntimeEnvDigest ?? brokerProcessEnvDigest;
    const loadEnv = effectiveEnv(currentRuntimeEnv);
    const resolved = await resolveRuntimeEntriesResilient(stateDir, loadEnv, {
      bypassModuleCache: true,
    });
    resolveFailures = resolved.failures;
    const { broker } = splitRuntimeEntries(resolved.entries);
    changed = false;
    const descriptors: BrokerBinding[] = [];
    for (const [id, loaded] of hosted) {
      if (!broker.some((entry) => entry.identity.id === id)) {
        changed = true;
        loaded.createBlocked = true;
      }
    }
    for (const id of [...failedRuntimes.keys()]) {
      if (!broker.some((entry) => entry.identity.id === id)) {
        failedRuntimes.delete(id);
      }
    }
    for (const entry of broker) {
      const agent = entry.identity.id;
      const loaded = hosted.get(agent);
      if (loaded) {
        let current: RuntimeFingerprint;
        try {
          current = fingerprint(entry, currentRuntimeEnv, targetEnvDigest);
        } catch {
          changed = true;
          loaded.createBlocked = true;
          log('runtime_load_failed', { agent, stage: 'stat' });
          continue;
        }
        const same = JSON.stringify(loaded.fingerprint) === JSON.stringify(current);
        if (!same || hostEnvDrifted) changed = true;
        // Healthy registered runtimes never block create/fork while a pending
        // upgrade or env/config drift waits for active sessions to drain.
        loaded.createBlocked = false;
        loaded.descriptor = describe(loaded.binding, loaded.descriptor.mcpSources);
        loaded.syncedCapabilities = capabilitiesKey(loaded.descriptor);
        startObserving(agent, loaded);
        descriptors.push(loaded.descriptor);
        continue;
      }
      const sources = new Set<string>();
      const outcome = await loadBrokerRuntimeEntryResilient({
        entry,
        stateDir,
        loadEnv,
        sessionMcp: (source) => {
          sources.add(source);
          return mcp(source);
        },
        sessionProviders: providers,
        quotaScope: (identity, accountIdentity) => quotaStore.scope(identity, accountIdentity),
        peekQuotaScope: (identity, accountIdentity) =>
          quotaStore.peekVerifiedScope(identity, accountIdentity),
      });
      if (!outcome.ok) {
        let failedMtimeMs = -1;
        let failedSize = -1;
        try {
          const st = statSync(entry.module);
          failedMtimeMs = st.mtimeMs;
          failedSize = st.size;
        } catch {
          /* module missing or unreadable */
        }
        failedRuntimes.set(agent, {
          failure: outcome.failure,
          fingerprint: {
            module: entry.module,
            mtimeMs: failedMtimeMs,
            size: failedSize,
            optionsJson: JSON.stringify(entry.options ?? {}),
            runtimeEnvJson: JSON.stringify(currentRuntimeEnv),
            runtimeEnvDigest: brokerProcessEnvDigest,
          },
        });
        log('runtime_load_failed', {
          agent,
          stage: outcome.failure.stage,
          ...(outcome.failure.code ? { code: outcome.failure.code } : {}),
        });
        continue;
      }
      failedRuntimes.delete(agent);
      const { binding, mtimeMs, size } = outcome;
      const descriptor = describe(binding, [...sources]);
      const prefix = runtimeSourcePrefix(binding.identityNamespace ?? agent, binding.source);
      const current: RuntimeFingerprint = {
        module: entry.module,
        mtimeMs,
        size,
        optionsJson: JSON.stringify(entry.options ?? {}),
        runtimeEnvJson: JSON.stringify(currentRuntimeEnv),
        runtimeEnvDigest: targetEnvDigest,
      };
      // Record the broker process's own immutable env digest as the loaded fact
      // so a runtime newly loaded into an already-drifted broker never masks
      // stale PATH/env on subsequent attaches.
      const actualFingerprint: RuntimeFingerprint = {
        ...current,
        runtimeEnvDigest: brokerProcessEnvDigest,
      };
      const drifted = runtimeFingerprintDrifted(actualFingerprint, current) || hostEnvDrifted;
      if (drifted) changed = true;
      const runtime: Hosted = {
        agent,
        binding,
        descriptor,
        syncedCapabilities: capabilitiesKey(descriptor),
        prefix,
        fingerprint: actualFingerprint,
        writeTouched: false,
        managedSessions: new Set<string>(),
        reachable: false,
        createBlocked: false,
      };
      hosted.set(agent, runtime);
      startObserving(agent, runtime);
      descriptors.push(descriptor);
    }
    if (expectedRuntimes) {
      for (const expected of expectedRuntimes) {
        const loaded = hosted.get(expected.id);
        if (loaded) {
          if (
            loaded.fingerprint.module !== expected.module ||
            loaded.fingerprint.mtimeMs !== expected.mtimeMs ||
            loaded.fingerprint.size !== expected.size ||
            loaded.fingerprint.optionsJson !== expected.optionsJson
          ) {
            changed = true;
          }
          continue;
        }
        const failed = failedRuntimes.get(expected.id);
        if (
          failed &&
          !hostEnvDrifted &&
          failed.fingerprint.module === expected.module &&
          failed.fingerprint.mtimeMs === expected.mtimeMs &&
          failed.fingerprint.size === expected.size &&
          failed.fingerprint.optionsJson === expected.optionsJson
        ) {
          // Same broken module/options/env already isolated in this broker;
          // restarting with identical bytes would fail identically in a loop.
          continue;
        }
        changed = true;
      }
      for (const [id, loaded] of hosted) {
        if (!expectedRuntimes.some((expected) => expected.id === id)) {
          changed = true;
          loaded.createBlocked = true;
        }
      }
    }
    return descriptors;
  }

  function syncDescriptor(runtime: Hosted): Pick<BrokerBinding, 'adapter' | 'methods'> | undefined {
    const latest = describe(runtime.binding, runtime.descriptor.mcpSources);
    runtime.descriptor = latest;
    const latestKey = capabilitiesKey(latest);
    if (latestKey === runtime.syncedCapabilities) return undefined;
    runtime.syncedCapabilities = latestKey;
    return { adapter: latest.adapter, methods: latest.methods };
  }

  const activeCancellations = new Map<string, AbortController>();
  function abortActiveCancellations(reason: PierError): void {
    for (const [id, controller] of activeCancellations) {
      activeCancellations.delete(id);
      controller.abort(reason);
    }
  }

  async function invoke(runtime: Hosted, call: BrokerCall): Promise<BrokerCallResult> {
    const { method, agent, operationId, cancelId } = call;
    const { adapter } = runtime.binding;
    const args = call.args.map((value) => (value === null ? undefined : value));
    const issues: NonNullable<BrokerCallResult['issues']> = [];
    if (method === 'list' && call.reportIssues)
      args[0] = (error: PierError) => issues.push(serializePierError(error));
    let cancelController: AbortController | undefined;
    if (method === 'readQuota' && cancelId) {
      cancelController = new AbortController();
      activeCancellations.set(cancelId, cancelController);
      args[0] = {
        ...(args[0] && typeof args[0] === 'object' ? (args[0] as object) : {}),
        signal: cancelController.signal,
      };
    }
    if (operationId && (method === 'send' || method === 'create' || method === 'fork')) {
      const cwd =
        call.cwd ??
        (method === 'create' ? String(args[0]) : (await adapter.lookup(String(args[0]))).cwd);
      const onStream = (nativeId: string, update: NativeStreamUpdate) => {
        if (!nativeIdPattern.test(nativeId))
          throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
        runtime.managedSessions.add(nativeId);
        const opMeta = operationMeta.get(operationId);
        if (opMeta && !opMeta.nativeId) opMeta.nativeId = nativeId;
        const session = { id: runtime.prefix + '.' + nativeId, cwd, agent };
        emit({ type: 'stream_update', epoch, seq: ++seq, session, request: operationId, update });
      };
      const index = method === 'fork' ? 1 : 4;
      args[index] = {
        ...(args[index] as object),
        requestId: operationId,
        onStream:
          method === 'send'
            ? (update: NativeStreamUpdate) => onStream(String(args[0]), update)
            : onStream,
      };
    }
    let value: unknown;
    try {
      value = await Reflect.apply(adapter[method]!, adapter, args);
    } catch (error) {
      const capabilities = syncDescriptor(runtime);
      if (capabilities) client?.send({ method: 'broker.capabilities', agent, capabilities });
      throw error;
    } finally {
      if (cancelId && cancelController && activeCancellations.get(cancelId) === cancelController) {
        activeCancellations.delete(cancelId);
      }
    }
    const result: BrokerCallResult = {
      value: method === 'readImage' ? encodeBrokerImage(value as Uint8Array) : value,
    };
    if (issues.length) result.issues = issues;
    if (method === 'readObserved' || method === 'read') {
      const messages =
        method === 'readObserved'
          ? (value as { detail?: { messages?: unknown[] } } | null | undefined)?.detail?.messages
          : (value as { messages?: unknown[] } | null | undefined)?.messages;
      if (Array.isArray(messages) && messages.length > 0) {
        result.messageDigests = messages.map((message) => computeMessageDigest(message));
      }
    }

    // Synchronous v1 accessors may use the runtime's own store or a different profile name.
    const sessions: NativeSession[] =
      method === 'list'
        ? (value as NativeSession[])
        : method === 'lookup' || method === 'locate'
          ? [value as NativeSession]
          : method === 'resolveNativeSession'
            ? value
              ? [value as NativeSession]
              : []
            : method === 'read'
              ? [(value as { session: NativeSession }).session]
              : method === 'readObserved'
                ? [(value as { detail: { session: NativeSession } }).detail.session]
                : [];
    const legacy = adapter as Adapter & { dialogueMcpAccess?: Adapter['pierMcpAccess'] };
    if (
      sessions.length &&
      (adapter.pierMcpAccess || legacy.dialogueMcpAccess || adapter.sessionProvider)
    ) {
      result.bindings = sessions.map(({ nativeId }) => ({
        nativeId,
        access: adapter.pierMcpAccess?.(nativeId) ?? legacy.dialogueMcpAccess?.(nativeId),
        provider: adapter.sessionProvider?.(nativeId),
      }));
    }
    const capabilities = syncDescriptor(runtime);
    if (capabilities) result.capabilities = capabilities;
    return result;
  }

  async function execute(call: BrokerCall) {
    const runtime = hosted.get(call.agent);
    if (!runtime || typeof runtime.binding.adapter[call.method] !== 'function')
      throw new PierError('runtime_unavailable', '此运行时不支持该操作。', 409);
    const { method, operationId } = call;
    if ((method === 'create' || method === 'fork') && runtime.createBlocked) {
      const current = await status(2_000);
      throw buildReloadRequiredError(current);
    }
    const targetNativeId =
      method !== 'create' && method !== 'fork' && typeof call.args[0] === 'string'
        ? call.args[0]
        : undefined;
    if (writeMethods.has(method)) {
      runtime.writeTouched = true;
      if (targetNativeId && method !== 'setPermissionMode') {
        runtime.managedSessions.add(targetNativeId);
      }
    }
    const { scope, mcpServers, scopedMcpServers, mcpCeiling } = call;
    const invokeAdapter = () =>
      calls.run({ scope, mcpServers, scopedMcpServers, mcpCeiling }, () => invoke(runtime, call));
    if (!operationId || !writeMethods.has(method)) {
      const result = await invokeAdapter();
      if (method === 'create' || method === 'fork') {
        const raw = result.value as Receipt | undefined;
        if (raw?.nativeId && nativeIdPattern.test(raw.nativeId)) {
          runtime.managedSessions.add(raw.nativeId);
        }
      }
      return result;
    }
    const prior = operations.get(operationId);
    if (prior || acknowledged.has(operationId)) {
      if (prior?.state === 'completed') return { value: prior.receipt };
      if (prior && prior.state !== 'in_flight')
        throw new PierError(prior.error.code, prior.error.message, prior.error.status);
      throw new PierError('delivery_unknown', '此操作已经登记，请查询原回执。', 409);
    }
    pendingReleasedOperations.delete(operationId);
    operations.set(operationId, { requestId: operationId, state: 'in_flight' });
    operationMeta.set(operationId, {
      requestId: operationId,
      agent: call.agent,
      method,
      ...(targetNativeId ? { nativeId: targetNativeId } : {}),
    });
    function settle(operation: BrokerOperationRecord) {
      operations.set(operation.requestId, operation);
      client?.send({ method: 'broker.operation', operation });
    }
    try {
      const result = await invokeAdapter();
      const nativeId = String(call.args[0]);
      let receipt: Receipt;
      if (method === 'create' || method === 'fork' || method === 'send') {
        const raw = result.value as Receipt;
        if (
          !raw?.nativeId ||
          !nativeIdPattern.test(raw.nativeId) ||
          (method === 'send' && raw.nativeId !== nativeId)
        )
          throw new PierError('delivery_unknown', '原生回执未对应有效会话。', 502);
        runtime.managedSessions.add(raw.nativeId);
        receipt =
          method === 'send' ? raw : { ...raw, sessionId: runtime.prefix + '.' + raw.nativeId };
      } else {
        receipt =
          method === 'interrupt' ? { nativeId, turnId: String(call.args[1]) } : { nativeId };
      }
      settle({ requestId: operationId, state: 'completed', receipt });
      return result;
    } catch (cause) {
      if (!(cause instanceof PierError)) reportSendFailureDiagnostic(cause);
      const error = normalizeSendFailure(cause);
      if (isTransientPreDeliveryJournalError(error)) {
        operations.delete(operationId);
        operationMeta.delete(operationId);
        const claimToken = call.claimToken;
        if (
          client &&
          clientSupportsOperationReleased &&
          !client.isClosed &&
          !client.socket.destroyed
        ) {
          client.send({
            method: 'broker.operation_released',
            requestId: operationId,
            ...(claimToken ? { claimToken } : {}),
          });
        } else {
          pendingReleasedOperations.set(operationId, claimToken);
          if (!client && !pending()) void scheduleIdle();
        }
        throw error;
      }
      settle({
        requestId: operationId,
        state: error.code === 'delivery_unknown' ? 'unknown' : 'failed',
        error: serializePierError(error),
      });
      throw error;
    }
  }

  async function status(
    perRuntimeTimeoutMs = DEFAULT_STATUS_PROBE_TIMEOUT_MS,
  ): Promise<BrokerStatus> {
    return probeBrokerStatus({
      meta,
      hosted,
      operations,
      operationMeta,
      unackedDurableEvents: events.durableCount(),
      pendingBindings: mutations.length,
      changed: changed || hostVersionDrifted || hostEnvDrifted,
      runtimeFailures: currentRuntimeFailures(),
      perRuntimeTimeoutMs,
      log,
    });
  }

  let checkingActivity = false;
  async function scheduleIdle(expired = false) {
    clearTimeout(idleTimer);
    if (closing || peers.size || pending() || checkingActivity) return;
    checkingActivity = true;
    let idle = false;
    try {
      const current = await status();
      idle = current.activeSessions === 0 && current.unknownRuntimes === 0;
    } catch {
      log('idle_check_failed');
    } finally {
      checkingActivity = false;
    }
    if (closing || peers.size || pending()) return;
    if (idle && expired) return close();
    // A source without observe() also needs a later activity check. Only a full
    // interval following an idle observation can authorize shutdown.
    idleTimer = setTimeout(() => void scheduleIdle(idle), idleMs);
  }

  function clearOrphanCheck() {
    clearTimeout(orphanTimer);
    orphanTimer = undefined;
    orphanDetectedAt = undefined;
    resetBrokerOrphanState(orphanState);
  }

  function scheduleOrphanCheck() {
    clearTimeout(orphanTimer);
    orphanTimer = undefined;
    if (closing || peers.size > 0 || !endpointIdentity) return;
    orphanTimer = setTimeout(() => {
      orphanTimer = undefined;
      if (closing || peers.size > 0 || !endpointIdentity) return;
      const check = isBrokerEndpointOrphaned(endpointIdentity, orphanState);
      if (!check.orphaned) {
        orphanDetectedAt = undefined;
        scheduleOrphanCheck();
        return;
      }
      const hasInFlight = [...operations.values()].some((op) => op.state === 'in_flight');
      if (hasInFlight) {
        orphanDetectedAt ??= Date.now();
        if (Date.now() - orphanDetectedAt < orphanMaxWaitMs) {
          scheduleOrphanCheck();
          return;
        }
      }
      try {
        log(`orphaned_${check.reason}`, hasInFlight ? { inFlightTimedOut: true } : undefined);
      } catch {
        /* stateDir may already have been deleted */
      }
      void close(undefined, { orphanReason: check.reason });
    }, orphanIntervalMs);
    orphanTimer.unref();
  }

  const server = createServer((socket) => {
    clearTimeout(idleTimer);
    clearOrphanCheck();
    const peer = new BrokerPeer(
      socket,
      async (request) => {
        if (closing) throw new PierError('runtime_unavailable', '运行时托管进程正在退出。', 503);
        switch (request.method) {
          case 'broker.status':
            return status();
          case 'broker.shutdown': {
            if (!request.force) {
              if (attaching || pending()) {
                const current = await status(
                  request.timeoutMs && request.timeoutMs > 0
                    ? Math.min(request.timeoutMs, 2_000)
                    : 2_000,
                );
                throw buildRuntimeBusyError(current);
              }
              const probeTimeout =
                request.timeoutMs && request.timeoutMs > 0
                  ? request.timeoutMs
                  : GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS;
              const current = await status(probeTimeout);
              if (current.activeSessions || current.unknownRuntimes || pending()) {
                throw buildRuntimeBusyError(current);
              }
            }
            await close(peer);
            return { stopped: true, pid: process.pid };
          }
          case 'broker.attach': {
            if (request.version !== runtimeBrokerProtocolVersion)
              throw new PierError('broker_version', '运行时托管协议版本不兼容。', 409);
            if (client && (client.isClosed || client.socket.destroyed || !client.socket.writable)) {
              client = undefined;
            }
            if (attaching && (attaching.isClosed || attaching.socket.destroyed)) {
              attaching = undefined;
            }
            if (client || attaching)
              throw new PierError('broker_busy', '运行时已由其他 Pier 服务连接。', 409);
            attaching = peer;
            try {
              syncHost(request.host);
              hostVersionDrifted = Boolean(
                request.hostVersion && request.hostVersion !== brokerVersion,
              );
              hostEnvDrifted = Boolean(
                request.host.runtimeEnvDigest &&
                request.host.runtimeEnvDigest !== brokerProcessEnvDigest,
              );
              if (hostEnvDrifted) log('env_drifted');
              const bindings = await load(
                request.host.runtimeEnv,
                request.host.expectedRuntimes,
                request.host.runtimeEnvDigest,
              );
              if (socket.destroyed || closing) return;
              const supportsOperationReleased = request.supportsOperationReleased === true;
              const supportsPaginatedReplay = request.supportsPaginatedReplay === true;
              const supportsChunkedReplay = request.supportsChunkedReplay === true;
              const failures = currentRuntimeFailures();
              const releasedOperations = supportsOperationReleased
                ? [...pendingReleasedOperations.entries()].map(([requestId, token]) => ({
                    requestId,
                    ...(token ? { claimToken: token } : {}),
                  }))
                : [];
              const attachOutcome = buildBoundedBrokerAttach({
                epoch,
                brokerVersion,
                bindings,
                runtimeFailures: failures,
                bindingMutations: [...mutations],
                activeOperations: [...operations.values()].filter((op) => op.state === 'in_flight'),
                settledOperations: [...operations.values()].filter(
                  (op) => op.state !== 'in_flight',
                ),
                releasedOperations,
                events,
                supportsPaginatedReplay,
                supportsChunkedReplay,
                maxFrameBytes: effectiveMaxFrameBytes,
                replayBatchBytes: effectiveReplayBatchBytes,
                pendingUpgrade: changed || hostVersionDrifted || hostEnvDrifted,
                reloadRecommended: false,
              });
              if (!attachOutcome.ok) throw attachOutcome.error;
              client = peer;
              clientSupportsOperationReleased = supportsOperationReleased;
              clientSupportsPaginatedReplay = supportsPaginatedReplay;
              clientSupportsChunkedReplay = supportsChunkedReplay;
              for (const waiter of [...hostWaiters]) waiter.resolve(peer);
              if (supportsOperationReleased) pendingReleasedOperations.clear();
              durableDispatchBlocked = false;
              pendingAttachState = attachOutcome.pendingState;
              replayInProgress = attachOutcome.replayInProgress;
              return attachOutcome.attachment;
            } finally {
              attaching = undefined;
            }
          }
        }
        if (client !== peer) throw new PierError('broker_detached', '未连接运行时托管进程。', 409);
        switch (request.method) {
          case 'broker.call':
            return execute(request.call);
          case 'broker.cancel': {
            const controller = activeCancellations.get(request.cancelId);
            if (controller) {
              activeCancellations.delete(request.cancelId);
              controller.abort(new PierError('aborted', '运行时调用已取消。', 499));
            }
            return;
          }
          case 'broker.syncHost':
            return syncHost(request.host);
          case 'broker.detach':
            // E4: Abort in-flight cancellable calls belonging to this client before clearing `client`.
            abortActiveCancellations(new PierError('broker_detached', '托管连接已分离。', 409));
            client = undefined;
            clientSupportsOperationReleased = false;
            clientSupportsPaginatedReplay = false;
            clientSupportsChunkedReplay = false;
            pendingAttachState = undefined;
            replayInProgress = false;
            return;
          case 'broker.replay': {
            if (request.epoch !== epoch)
              throw new PierError('broker_epoch', '托管进程已变化。', 409);
            try {
              const pageOutcome = buildBoundedBrokerReplayPage({
                epoch,
                afterSeq: request.afterSeq,
                chunkIndex: request.chunkIndex,
                chunkSeq: request.chunkSeq,
                stateCursor: request.stateCursor,
                requestedMaxBytes: request.maxBytes,
                pendingState: pendingAttachState,
                events,
                supportsChunkedReplay: clientSupportsChunkedReplay,
                maxFrameBytes: effectiveMaxFrameBytes,
                replayBatchBytes: effectiveReplayBatchBytes,
              });
              pendingAttachState = pageOutcome.pendingState;
              if (!pageOutcome.result.hasMore && !pageOutcome.result.nextStateCursor) {
                replayInProgress = false;
              }
              return pageOutcome.result;
            } catch (replayError) {
              if (replayError instanceof PierError && replayError.code === 'broker_version') {
                client = undefined;
                clientSupportsOperationReleased = false;
                clientSupportsPaginatedReplay = false;
                clientSupportsChunkedReplay = false;
                pendingAttachState = undefined;
                replayInProgress = false;
              }
              throw replayError;
            }
          }
          case 'broker.ack': {
            if (request.epoch !== epoch)
              throw new PierError('broker_epoch', '托管进程已变化。', 409);
            if (request.seq) {
              events.acknowledge(request.seq);
              if (replayInProgress && !pendingAttachState && !events.hasEventsAfter(request.seq)) {
                replayInProgress = false;
              }
            }
            if (request.bindingSeq)
              while (mutations.length && mutations[0].seq <= request.bindingSeq) mutations.shift();
            for (const id of request.operations ?? []) {
              const op = operations.get(id);
              if (op && op.state !== 'in_flight') {
                operations.delete(id);
                operationMeta.delete(id);
                acknowledged.set(id, true);
              }
            }
            return;
          }
          default:
            throw new PierError('invalid_request', '无效的托管请求。', 400);
        }
      },
      { maxFrameBytes: effectiveMaxFrameBytes },
    );
    peers.add(peer);
    socket.on('close', () => {
      if (client === peer) {
        client = undefined;
        clientSupportsOperationReleased = false;
        clientSupportsPaginatedReplay = false;
        clientSupportsChunkedReplay = false;
        pendingAttachState = undefined;
        replayInProgress = false;
        abortActiveCancellations(new PierError('broker_detached', '托管连接已断开。', 409));
      }
      peers.delete(peer);
      void scheduleIdle();
      scheduleOrphanCheck();
    });
  });

  async function close(
    caller?: BrokerPeer,
    options?: { orphanReason?: BrokerOrphanReason; allowProcessExit?: boolean },
  ) {
    if (closing) return;
    closing = true;
    abortActiveCancellations(new PierError('runtime_unavailable', '运行时托管进程正在退出。', 503));
    clearTimeout(idleTimer);
    clearOrphanCheck();
    const allowProcessExit = options?.allowProcessExit ?? true;
    for (const waiter of [...hostWaiters])
      waiter.reject(new PierError('provider_unavailable', '运行时托管进程正在退出。', 503));
    const preserveSocket = shouldPreserveBrokerSocketOnClose(
      endpointIdentity,
      options?.orphanReason,
    );
    if (!preserveSocket) server.close();
    for (const peer of peers) if (peer !== caller) peer.disconnect();
    let closeOutcome = { hadFailure: false, timedOut: false };
    try {
      closeOutcome = await closeHostedAdaptersBounded(hosted.values());
    } finally {
      const safe = (fn: () => void) => {
        try {
          fn();
        } catch {
          /* isolate cleanup failure so locks and socket files are always released */
        }
      };
      safe(() =>
        log(
          closeOutcome.timedOut
            ? 'close_timeout'
            : closeOutcome.hadFailure
              ? 'close_failed'
              : 'stopped',
        ),
      );
      safe(() => unsubscribeDiagnostics());
      safe(() => events.close());
      safe(() => cleanupOwnedBrokerFiles(paths, endpointIdentity, meta, options?.orphanReason));
      safe(() => quotaStore.close());
      safe(() => control.close());
      if (caller) setImmediate(() => safe(() => caller.disconnect()));
      if (allowProcessExit) {
        if (preserveSocket) {
          const exitCode = closeOutcome.timedOut ? 1 : 0;
          if (caller) {
            if (caller.socket.destroyed) {
              process.exit(exitCode);
            } else {
              let exited = false;
              const finish = () => {
                if (exited) return;
                exited = true;
                process.exit(exitCode);
              };
              caller.socket.once('close', finish);
              setTimeout(finish, 250).unref();
            }
          } else {
            process.exit(exitCode);
          }
        } else if (closeOutcome.timedOut) {
          // Bound orphaned broker lifetime when a hung adapter handle keeps the event loop alive.
          setTimeout(() => process.exit(1), 250).unref();
        }
      }
    }
  }

  try {
    rmSync(paths.socketPath, { force: true });
    server.listen(paths.socketPath);
    await once(server, 'listening');
    chmodSync(paths.socketPath, 0o600);
    writeFileAtomic(paths.pidFile, String(process.pid) + '\n', 0o600);
    writeFileAtomic(paths.metaFile, JSON.stringify(meta), 0o600);
    endpointIdentity = captureBrokerEndpointIdentity(paths.socketPath, paths.metaFile, meta);
    log('started');
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void close());
    void scheduleIdle();
    scheduleOrphanCheck();
  } catch (error) {
    await close(undefined, { allowProcessExit: false });
    throw error;
  }
}

export async function runRuntimeBrokerHandoff(
  entryScript: string,
  options: Options,
  execute: boolean,
) {
  const channel = fstatSync(3);
  if (!channel.isSocket() && !channel.isFIFO()) throw new Error('缺少运行时托管结果通道。');
  if (!execute) {
    const executor = spawn(process.execPath, [entryScript, runtimeBrokerCommand, '--execute'], {
      detached: true,
      stdio: [4, 'ignore', 'ignore', 3],
    });
    await once(executor, 'spawn');
    executor.unref();
    return;
  }
  if (process.stdin.isTTY || (await text(process.stdin)) !== 'start')
    throw new Error('未收到运行时托管交接确认。');
  let result: { pid: number } | { error: string };
  let failed = false;
  try {
    await startBroker(options);
    result = { pid: process.pid };
  } catch (error) {
    failed = true;
    result = {
      error:
        error instanceof Error && 'errcode' in error && error.errcode === 5
          ? '运行时托管进程已启动。'
          : '启动运行时托管进程失败。',
    };
    process.exitCode = 1;
  }
  try {
    writeFileSync(3, JSON.stringify(result));
  } finally {
    closeSync(3);
  }
  if (failed) {
    // Bound exit in case a preserved socket handle keeps the event loop alive after startup failure.
    setTimeout(() => process.exit(1), 50).unref();
  }
}
