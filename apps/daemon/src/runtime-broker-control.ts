import type { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  PierError,
  type BrokerBlockingDetails,
  type RuntimeBrokerReloadResult,
  type RuntimeBrokerStatusSummary,
} from '@ai-pier/core';
import {
  BrokerDetachedError,
  BrokerPreDeliveryDetachedError,
  GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS,
  type BrokerStatus,
} from './runtime-broker-protocol.ts';
import { stopRuntimeBroker } from './runtime-broker-process.ts';

export interface RuntimeBrokerControl {
  status(): Promise<RuntimeBrokerStatusSummary>;
  reload(options?: { force?: boolean }): Promise<RuntimeBrokerReloadResult>;
  onReconnected?(listener: () => void): () => void;
}

export interface BrokerControlHost {
  readonly stateDir: string;
  readonly hostVersion: string;
  agents(): string[];
  isDetaching(): boolean;
  isPeerClosed(): boolean;
  hasActiveOperations(): boolean;
  activeOperationCount(): number;
  isReplacementPending(): boolean;
  waitForHandoff(): Promise<void>;
  acquireHandoff(): () => void;
  setManualReloading(running: boolean): void;
  cancelReplacementRetry(): void;
  /** Status query routed through the client handoff barrier (for external status probes). */
  requestStatus(): Promise<BrokerStatus>;
  /** Direct raw-peer status query bypassing handoffGate (safe to call while holding handoff). */
  requestStatusRaw(): Promise<BrokerStatus>;
  requestShutdown(options: {
    force?: boolean;
    timeoutMs?: number;
  }): Promise<{ stopped?: boolean; pid?: number }>;
  relaunchSocket(): Promise<Socket>;
  adoptSocket(socket: Socket): Promise<void>;
  markConnected(): void;
  onReconnected(): void;
  onReloadFinished(): void;
  onBusyRejected?(): void;
  subscribeReconnected?(listener: () => void): () => void;
}

const RELAUNCH_RETRY_DELAYS_MS = [40, 80, 150, 250, 400, 600] as const;

export function emptyBrokerStatusSummary(
  hosted: boolean,
  hostVersion?: string,
  agents: string[] = [],
): RuntimeBrokerStatusSummary {
  return {
    running: false,
    hosted,
    ...(hostVersion ? { hostVersion } : {}),
    agents,
    activeOperations: 0,
    unsettledReceipts: 0,
    activeSessions: 0,
    unknownRuntimes: 0,
    unackedDurableEvents: 0,
    pendingBindings: 0,
    pendingApprovals: 0,
    pendingQuestions: 0,
    pendingUpgrade: false,
    reloadRecommended: false,
    blockingRuntimes: [],
    blockingSessions: [],
  };
}

export function normalizeBrokerStatusSummary(
  raw: BrokerStatus,
  options: {
    hostVersion: string;
    replacementPending: boolean;
    clientActiveOperations: number;
  },
): RuntimeBrokerStatusSummary {
  const activeOperations = Math.max(raw.activeOperations, options.clientActiveOperations);
  const pendingBindings = raw.pendingBindings ?? 0;
  const stale =
    options.replacementPending ||
    raw.pendingUpgrade ||
    raw.reloadRecommended ||
    raw.brokerVersion !== options.hostVersion;
  const busy =
    raw.activeSessions > 0 ||
    raw.unknownRuntimes > 0 ||
    activeOperations > 0 ||
    raw.unsettledReceipts > 0 ||
    raw.unackedDurableEvents > 0 ||
    pendingBindings > 0;
  const pendingUpgrade = stale && busy;
  const reloadRecommended = stale && !busy;
  const suggestion =
    raw.suggestion ??
    (pendingUpgrade
      ? '等待活跃会话结束后自动重载，或在确认安全后执行强制重载（pier runtime stop --force）。'
      : reloadRecommended
        ? '当前无活跃阻塞会话，可直接重载运行时托管进程（pier runtime stop）。'
        : undefined);
  return {
    running: true,
    hosted: true,
    pid: raw.pid,
    epoch: raw.epoch,
    startedAt: raw.startedAt,
    brokerVersion: raw.brokerVersion,
    hostVersion: options.hostVersion,
    agents: raw.agents,
    activeOperations,
    unsettledReceipts: raw.unsettledReceipts,
    activeSessions: raw.activeSessions,
    unknownRuntimes: raw.unknownRuntimes,
    unackedDurableEvents: raw.unackedDurableEvents,
    pendingBindings,
    pendingApprovals: raw.pendingApprovals,
    pendingQuestions: raw.pendingQuestions,
    pendingUpgrade,
    reloadRecommended,
    blockingRuntimes: raw.blockingRuntimes ?? [],
    blockingSessions: raw.blockingSessions ?? [],
    ...(suggestion ? { suggestion } : {}),
  };
}

export async function inspectBrokerControlStatus(
  host: BrokerControlHost,
): Promise<RuntimeBrokerStatusSummary> {
  if (host.isDetaching()) throw new BrokerPreDeliveryDetachedError();
  try {
    const raw = await host.requestStatus();
    return normalizeBrokerStatusSummary(raw, {
      hostVersion: host.hostVersion,
      replacementPending: host.isReplacementPending(),
      clientActiveOperations: host.activeOperationCount(),
    });
  } catch (error) {
    if (host.isDetaching() || error instanceof BrokerDetachedError) throw error;
    if (host.isPeerClosed()) {
      return emptyBrokerStatusSummary(true, host.hostVersion, host.agents());
    }
    throw error;
  }
}

async function relaunchWithBriefRetry(
  relaunch: () => Promise<Socket>,
  isDetaching: () => boolean,
): Promise<Socket> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RELAUNCH_RETRY_DELAYS_MS.length; attempt += 1) {
    if (isDetaching()) throw new BrokerPreDeliveryDetachedError();
    try {
      return await relaunch();
    } catch (error) {
      lastError = error;
      const waitMs = RELAUNCH_RETRY_DELAYS_MS[attempt];
      if (waitMs === undefined) break;
      await delay(waitMs);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new PierError('runtime_unavailable', '无法重新启动运行时托管进程。', 503);
}

function buildClientBusyError(
  summary: RuntimeBrokerStatusSummary | undefined,
  activeCount: number,
): PierError {
  const details: BrokerBlockingDetails = {
    activeSessions: summary?.activeSessions ?? 0,
    activeOperations: Math.max(summary?.activeOperations ?? 0, activeCount),
    unsettledReceipts: summary?.unsettledReceipts ?? 0,
    unackedDurableEvents: summary?.unackedDurableEvents ?? 0,
    pendingBindings: summary?.pendingBindings ?? 0,
    pendingApprovals: summary?.pendingApprovals ?? 0,
    pendingQuestions: summary?.pendingQuestions ?? 0,
    unknownRuntimes: summary?.unknownRuntimes ?? 0,
    blockingRuntimes: summary?.blockingRuntimes ?? [],
    blockingSessions: summary?.blockingSessions ?? [],
    pendingUpgrade: true,
    reloadRecommended: false,
    suggestion:
      summary?.suggestion ??
      '等待活跃操作结束后自动重载，或在确认安全后执行强制重载（pier runtime stop --force）。',
  };
  return new PierError(
    'runtime_busy',
    '运行时仍有活跃会话或未完成操作，请等待结束或使用强制重载。',
    409,
    undefined,
    details,
  );
}

export async function executeBrokerReload(
  host: BrokerControlHost,
  options: { force?: boolean } = {},
): Promise<RuntimeBrokerReloadResult> {
  if (host.isDetaching()) throw new BrokerPreDeliveryDetachedError();
  const force = options.force === true;
  host.cancelReplacementRetry();
  await host.waitForHandoff();
  if (host.isDetaching()) throw new BrokerPreDeliveryDetachedError();

  // Claim manual reload ownership and acquire handoff BEFORE preflight status RPC
  // so BrokerReplacement's retry timer cannot race with preflight or shutdown.
  host.cancelReplacementRetry();
  host.setManualReloading(true);
  const releaseHandoff = host.acquireHandoff();
  let previousPid: number | undefined;
  let rejectedBusy = false;
  try {
    if (!host.isPeerClosed()) {
      const before = await host.requestStatusRaw().catch(() => undefined);
      previousPid = before?.pid;
      if (!force && host.hasActiveOperations()) {
        rejectedBusy = true;
        const summary = before
          ? normalizeBrokerStatusSummary(before, {
              hostVersion: host.hostVersion,
              replacementPending: host.isReplacementPending(),
              clientActiveOperations: host.activeOperationCount(),
            })
          : undefined;
        throw buildClientBusyError(summary, host.activeOperationCount());
      }
    } else if (!force && host.hasActiveOperations()) {
      rejectedBusy = true;
      throw buildClientBusyError(undefined, host.activeOperationCount());
    }

    if (!host.isPeerClosed()) {
      if (force) {
        try {
          const stopped = await host.requestShutdown({
            force: true,
            timeoutMs: GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS,
          });
          if (typeof stopped?.pid === 'number') previousPid = stopped.pid;
        } catch (error) {
          // Broker may close the UDS right after shutting down or be hung; ensure it is stopped before relaunch.
          if (host.isDetaching()) throw new BrokerPreDeliveryDetachedError();
          if (error instanceof BrokerDetachedError) throw error;
          if (
            !(
              error instanceof PierError &&
              (error.code === 'delivery_unknown' || error.code === 'broker_detached')
            )
          ) {
            await stopRuntimeBroker(host.stateDir, { force: true }).catch(() => undefined);
          }
        }
      } else {
        try {
          const stopped = await host.requestShutdown({
            force: false,
            timeoutMs: GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS,
          });
          if (typeof stopped?.pid === 'number') previousPid = stopped.pid;
        } catch (error) {
          if (error instanceof PierError && error.code === 'runtime_busy') rejectedBusy = true;
          throw error;
        }
      }
    } else if (force) {
      await stopRuntimeBroker(host.stateDir, { force: true }).catch(() => undefined);
    }

    const nextSocket = await relaunchWithBriefRetry(
      () => host.relaunchSocket(),
      () => host.isDetaching(),
    );
    if (host.isDetaching()) {
      nextSocket.destroy();
      throw new BrokerPreDeliveryDetachedError();
    }
    await host.adoptSocket(nextSocket);
    host.markConnected();
    host.onReconnected();
  } finally {
    host.setManualReloading(false);
    releaseHandoff();
    host.onReloadFinished();
    if (rejectedBusy) host.onBusyRejected?.();
  }

  const status = await inspectBrokerControlStatus(host);
  return {
    reloaded: true,
    forced: force,
    ...(previousPid !== undefined ? { previousPid } : {}),
    status,
  };
}

/** Single-flight status + reload controller attached to a RuntimeBrokerClient. */
export function createBrokerControl(host: BrokerControlHost): RuntimeBrokerControl {
  let activeReload: { force: boolean; promise: Promise<RuntimeBrokerReloadResult> } | undefined;
  return {
    status: () => inspectBrokerControlStatus(host),
    ...(host.subscribeReconnected && {
      onReconnected: (listener: () => void) => host.subscribeReconnected!(listener),
    }),
    async reload(options: { force?: boolean } = {}): Promise<RuntimeBrokerReloadResult> {
      const force = options.force === true;
      const inflight = activeReload;
      if (inflight) {
        if (!force || inflight.force) return inflight.promise;
        try {
          return await inflight.promise;
        } catch (error) {
          if (!(error instanceof PierError && error.code === 'runtime_busy')) throw error;
        }
      }
      const promise = executeBrokerReload(host, { force });
      activeReload = { force, promise };
      try {
        return await promise;
      } finally {
        if (activeReload?.promise === promise) activeReload = undefined;
      }
    },
  };
}
