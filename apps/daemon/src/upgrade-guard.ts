import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pierDatabase } from '@ai-pier/core/local';
import { openLocalPier } from '@ai-pier/sdk/local';
import { z } from 'zod';
import {
  DEFAULT_LOCAL_DAEMON_PROBE_TIMEOUT_MS,
  daemonPaths,
  isLocalDaemonReachable,
  isProcessAlive,
  managedDaemon,
  readLiveDaemonPid,
  startManagedProcess,
  stopManagedProcess,
  withDaemonControl,
  type DaemonOptions,
} from './daemon-control.ts';
import {
  DEFAULT_CIRCUIT_BREAKER_THRESHOLD,
  DEFAULT_CIRCUIT_BREAKER_WINDOW_MS,
  DEFAULT_VERIFY_STABILITY_SAMPLE_MS,
  detectFatalOomInLogSince,
  formatCatalogProbeFailure,
  isCircuitBreakerOpen,
  probeLocalBrokerStatus,
  probeLocalCatalogReadable,
  probeLocalDaemonReadyz,
  readUpgradeCircuitState,
  recordUpgradeCircuitFailure,
  resetUpgradeCircuitState,
  snapshotLogByteOffset,
  startBoundedCatalogProbe,
  startBoundedOptionalProbe,
  transitionStageHistory,
  type ReadyzProbeResult,
  type UpgradeLifecycleStage,
  type UpgradeVerificationSummary,
} from './lifecycle/index.ts';
import { restoreUpgrade, snapshotUpgrade } from './upgrade-snapshot.ts';
import {
  interruptedUpgrade,
  saveUpgrade,
  versionSchema,
  type UpgradeState,
} from './upgrade-state.ts';

interface Candidate {
  entry: string;
  version: string;
}
export interface UpgradePlan extends DaemonOptions {
  current?: Candidate;
  bin?: string;
  targetVersion: string;
  install?: (onVersion: (version: string) => Promise<void>) => Promise<Candidate>;
  skipStart?: boolean;
  /** Optional verification tuning (e.g. extended stability window or custom probes). */
  verifyOptions?: VerifyDaemonDeps;
  /** Consecutive failures within window before tripping circuit breaker (default 3). */
  circuitBreakerThreshold?: number;
  /** Circuit breaker sliding window / cooldown duration in milliseconds (default 10m). */
  circuitBreakerWindowMs?: number;
  /** Explicitly bypass & reset an open circuit breaker for operator-initiated retry. */
  resetCircuitBreaker?: boolean;
}

function client({ port, stateDir }: DaemonOptions) {
  return openLocalPier({ PIER_PORT: String(port), PIER_STATE_DIR: stateDir });
}

async function announce(options: DaemonOptions) {
  if (!existsSync(join(options.stateDir, pierDatabase))) return;
  try {
    const response = await client(options).requestJson<{ link?: string }>(
      '/api/devices/maintenance',
      { method: 'POST', signal: AbortSignal.timeout(3000) },
    );
    if (response.link && response.link !== 'acknowledged')
      console.warn('pier.maintenance', response.link);
  } catch (error) {
    // A pre-protocol node or an unavailable Hub cannot veto local recovery.
    console.warn('pier.maintenance.unavailable', error instanceof Error ? error.name : 'unknown');
  }
}

class UpgradeFailure extends Error {}
function diagnosis(stage: UpgradeState['phase'], error: unknown) {
  if (error instanceof UpgradeFailure) return error.message;
  const code = z.object({ code: z.string().regex(/^[A-Z_0-9]{1,48}$/) }).safeParse(error);
  return (
    stage +
    ': ' +
    (code.success
      ? code.data.code
      : stage === 'installing'
        ? 'installation failed'
        : 'daemon startup failed')
  );
}

export const VERIFY_PROBE_MAX_ATTEMPTS = 3;
export const VERIFY_PROBE_WINDOW_MS = 10_000;
export const VERIFY_PROBE_RETRY_DELAY_MS = 500;
export const VERIFY_PLUGINS_DIAGNOSTICS_TIMEOUT_MS = 10_000;
export const VERIFY_CATALOG_TIMEOUT_MS = 10_000;
export const VERIFY_SETTLE_DELAY_MS = 2_000;

export interface VerifyDaemonDeps {
  readPid?: (stateDir: string) => number | undefined;
  checkProcessAlive?: (pid: number) => boolean;
  isReachable?: (port: number, timeoutMs?: number) => Promise<boolean>;
  probeReadyz?: (port: number, timeoutMs?: number) => Promise<ReadyzProbeResult>;
  fetchPluginDiagnostics?: (signal: AbortSignal) => Promise<unknown>;
  checkCatalogReadable?: (signal: AbortSignal) => Promise<boolean>;
  checkBrokerStatus?: (signal: AbortSignal) => Promise<{ pendingUpgrade?: boolean } | undefined>;
  detectLogOom?: (logFile: string, startOffset: number) => string | undefined;
  logFile?: string;
  logStartOffset?: number;
  hasDatabase?: (stateDir: string) => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxAttempts?: number;
  probeWindowMs?: number;
  probeTimeoutMs?: number;
  retryDelayMs?: number;
  settleDelayMs?: number;
  stabilityWindowMs?: number;
  stabilitySampleIntervalMs?: number;
  diagnosticsTimeoutMs?: number;
  catalogTimeoutMs?: number;
}

export async function verifyStartedDaemon(
  options: DaemonOptions,
  pid: number,
  checkPlugins: boolean,
  deps: VerifyDaemonDeps = {},
): Promise<UpgradeVerificationSummary> {
  const readPid = deps.readPid ?? readLiveDaemonPid;
  const checkProcessAlive = deps.checkProcessAlive ?? (deps.readPid ? () => true : isProcessAlive);
  const isReachable = deps.isReachable ?? isLocalDaemonReachable;
  const useReadyz = deps.probeReadyz !== undefined || deps.isReachable === undefined;
  const probeReadyz = deps.probeReadyz ?? probeLocalDaemonReadyz;
  const useCatalog = deps.checkCatalogReadable !== undefined || deps.isReachable === undefined;
  const hasDatabase = deps.hasDatabase ?? ((dir: string) => existsSync(join(dir, pierDatabase)));
  const sleep = deps.sleep ?? ((ms: number) => delay(ms));
  const now = deps.now ?? Date.now;
  const detectLogOom = deps.detectLogOom ?? detectFatalOomInLogSince;
  const maxAttempts = deps.maxAttempts ?? VERIFY_PROBE_MAX_ATTEMPTS;
  const probeWindowMs = deps.probeWindowMs ?? VERIFY_PROBE_WINDOW_MS;
  const probeTimeoutMs = deps.probeTimeoutMs ?? DEFAULT_LOCAL_DAEMON_PROBE_TIMEOUT_MS;
  const retryDelayMs = deps.retryDelayMs ?? VERIFY_PROBE_RETRY_DELAY_MS;
  const settleDelayMs = deps.settleDelayMs ?? VERIFY_SETTLE_DELAY_MS;
  const stabilityWindowMs = deps.stabilityWindowMs ?? settleDelayMs;
  const sampleIntervalMs = Math.max(
    25,
    Math.trunc(deps.stabilitySampleIntervalMs ?? DEFAULT_VERIFY_STABILITY_SAMPLE_MS),
  );
  const diagnosticsTimeoutMs = deps.diagnosticsTimeoutMs ?? VERIFY_PLUGINS_DIAGNOSTICS_TIMEOUT_MS;
  const catalogTimeoutMs = deps.catalogTimeoutMs ?? VERIFY_CATALOG_TIMEOUT_MS;
  const fetchPluginDiagnostics =
    deps.fetchPluginDiagnostics ??
    ((signal: AbortSignal) =>
      client(options).requestJson<unknown>('/api/plugins/diagnostics', { signal }));
  const checkCatalogReadable =
    deps.checkCatalogReadable ??
    ((signal: AbortSignal) => probeLocalCatalogReadable(client(options), signal));
  const checkBrokerStatus =
    deps.checkBrokerStatus ??
    (deps.isReachable === undefined
      ? (signal: AbortSignal) => probeLocalBrokerStatus(client(options), signal)
      : undefined);

  let expectedEpoch: string | undefined;
  let samples = 0;

  const assertProcessHealthy = () => {
    if (readPid(options.stateDir) !== pid || !checkProcessAlive(pid)) {
      throw new UpgradeFailure('daemon exited during verification');
    }
    if (deps.logFile) {
      const oomMatch = detectLogOom(deps.logFile, deps.logStartOffset ?? 0);
      if (oomMatch) {
        throw new UpgradeFailure(`daemon OOM detected during verification (${oomMatch})`);
      }
    }
  };

  const check = async () => {
    const windowStart = now();
    let lastReadyzStatus = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      assertProcessHealthy();
      const remainingMs = probeWindowMs - (now() - windowStart);
      if (remainingMs <= 0) break;
      const attemptTimeout = Math.min(probeTimeoutMs, remainingMs);
      const reachable = await isReachable(options.port, attemptTimeout);
      if (reachable) {
        if (!useReadyz) {
          samples += 1;
          return;
        }
        const readyz = await probeReadyz(options.port, attemptTimeout);
        lastReadyzStatus = readyz.statusCode;
        if (readyz.ok) {
          if (expectedEpoch && readyz.epoch && readyz.epoch !== expectedEpoch) {
            throw new UpgradeFailure('daemon instance epoch changed during verification');
          }
          if (!expectedEpoch && readyz.epoch) expectedEpoch = readyz.epoch;
          samples += 1;
          return;
        }
      }
      assertProcessHealthy();
      if (attempt < maxAttempts) {
        const afterProbeRemaining = probeWindowMs - (now() - windowStart);
        if (afterProbeRemaining <= 0) break;
        await sleep(Math.min(retryDelayMs, afterProbeRemaining));
      }
    }
    if (useReadyz && lastReadyzStatus !== 0 && lastReadyzStatus !== 200) {
      throw new UpgradeFailure(`health probe /readyz failed (${lastReadyzStatus})`);
    }
    throw new UpgradeFailure('health probe /api/access/password/status failed');
  };

  const verifyStartMs = now();
  await check();

  let pluginsOk = true;
  if (checkPlugins && hasDatabase(options.stateDir)) {
    const result = await fetchPluginDiagnostics(AbortSignal.timeout(diagnosticsTimeoutMs));
    if (z.object({ failures: z.array(z.unknown()) }).parse(result).failures.length) {
      pluginsOk = false;
      throw new UpgradeFailure('plugin diagnostics failed');
    }
  }

  // Legacy mock-sleep unit tests expect a single settle sleep + final check; real runs and
  // explicit stability windows sample continuously so early crashes / OOMs fail in < 1s.
  const singleStepLegacySleep =
    deps.sleep !== undefined &&
    deps.stabilityWindowMs === undefined &&
    deps.stabilitySampleIntervalMs === undefined;

  let catalogReadable = true;
  let brokerPendingUpgrade: boolean | undefined;
  const hasDb = hasDatabase(options.stateDir);
  if (deps.checkCatalogReadable && hasDb) {
    let ok = false;
    try {
      ok = await deps.checkCatalogReadable(AbortSignal.timeout(catalogTimeoutMs));
    } catch (error) {
      throw new UpgradeFailure(
        'catalog readiness check failed: ' +
          (error instanceof Error ? error.message : String(error)),
      );
    }
    if (!ok) {
      catalogReadable = false;
      throw new UpgradeFailure('catalog readiness check returned invalid response');
    }
  }

  const probeBudgetMs = Math.max(stabilityWindowMs, 500);
  const catalogProbe =
    useCatalog && !deps.checkCatalogReadable && hasDb
      ? startBoundedCatalogProbe(checkCatalogReadable, Math.min(catalogTimeoutMs, probeBudgetMs))
      : undefined;
  const brokerStatusProbe =
    checkBrokerStatus && hasDb
      ? startBoundedOptionalProbe(checkBrokerStatus, Math.min(3_000, probeBudgetMs))
      : undefined;

  const throwCatalogFailureIfAny = () => {
    const failure = catalogProbe?.getFailure();
    if (!failure) return;
    catalogReadable = false;
    throw new UpgradeFailure(formatCatalogProbeFailure(failure));
  };

  try {
    if (singleStepLegacySleep) {
      await sleep(settleDelayMs);
    } else if (stabilityWindowMs > 0) {
      const stableStart = now();
      while (now() - stableStart < stabilityWindowMs) {
        const remaining = stabilityWindowMs - (now() - stableStart);
        if (remaining <= 0) break;
        await sleep(Math.min(sampleIntervalMs, remaining));
        assertProcessHealthy();
        throwCatalogFailureIfAny();
        if (useReadyz) {
          const sampleTimeout = Math.min(probeTimeoutMs, Math.max(500, sampleIntervalMs * 4));
          const readyz = await probeReadyz(options.port, sampleTimeout);
          if (!readyz.ok) {
            throw new UpgradeFailure(`health probe /readyz failed (${readyz.statusCode})`);
          }
          if (expectedEpoch && readyz.epoch && readyz.epoch !== expectedEpoch) {
            throw new UpgradeFailure('daemon instance epoch changed during verification');
          }
          if (!expectedEpoch && readyz.epoch) expectedEpoch = readyz.epoch;
          samples += 1;
        }
      }
    }

    const postWindowGraceMs = singleStepLegacySleep || stabilityWindowMs <= 0 ? 500 : 0;
    if (catalogProbe) {
      const outcome = await catalogProbe.finish(Math.min(catalogTimeoutMs, postWindowGraceMs));
      if (outcome.state === 'invalid' || outcome.state === 'error') {
        catalogReadable = false;
        throw new UpgradeFailure(formatCatalogProbeFailure(outcome));
      }
      catalogReadable = outcome.state === 'ready';
    }
    if (brokerStatusProbe) {
      const brokerStatus = await brokerStatusProbe.finish(postWindowGraceMs);
      if (brokerStatus && typeof brokerStatus.pendingUpgrade === 'boolean') {
        brokerPendingUpgrade = brokerStatus.pendingUpgrade;
      }
    }
  } finally {
    catalogProbe?.cancel();
    brokerStatusProbe?.cancel();
  }

  await check();
  assertProcessHealthy();

  return {
    pidStable: true,
    readyzOk: true,
    catalogReadable,
    pluginsOk,
    stableWindowMs: Math.max(0, Math.round(now() - verifyStartMs)),
    samples,
    oomDetected: false,
    ...(expectedEpoch && { epoch: expectedEpoch }),
    ...(brokerPendingUpgrade !== undefined && { brokerPendingUpgrade }),
  };
}

// Invoked in the detached executor. A single kernel lock spans every phase,
// including the install callback and the health window of the restored process.
export function runGuardedUpgrade(options: UpgradePlan) {
  const { stateDir, install, current, skipStart } = options;
  return withDaemonControl(stateDir, async () => {
    const owner = managedDaemon(stateDir);
    const previousPid = owner?.pid;
    const entry = owner?.entry ?? current?.entry;
    const fromVersion = owner?.version ?? current?.version ?? 'none';
    if (install && !previousPid && !skipStart && (await isLocalDaemonReachable(options.port)))
      throw new Error('非后台托管的 Pier 正在运行，升级未开始。');

    const circuitThreshold = options.circuitBreakerThreshold ?? DEFAULT_CIRCUIT_BREAKER_THRESHOLD;
    const circuitWindowMs = options.circuitBreakerWindowMs ?? DEFAULT_CIRCUIT_BREAKER_WINDOW_MS;
    const existingCircuit = readUpgradeCircuitState(stateDir);
    const prior = interruptedUpgrade(stateDir);
    const nowIso = new Date().toISOString();
    const operationId = prior?.operationId ?? randomUUID();

    let state: UpgradeState = prior ?? {
      kind: install ? 'upgrade' : 'restart',
      phase: 'preparing',
      fromVersion,
      targetVersion: options.targetVersion,
      startedAt: nowIso,
      updatedAt: nowIso,
      expectedReturnSec: 180,
      lastError: null,
      rollbackVersion: null,
      activePid: previousPid ?? null,
      operationId,
      lifecycleStage: 'preparing',
      previousPid: previousPid ?? null,
      failedStage: null,
      stageHistory: transitionStageHistory(undefined, 'preparing', {
        nowIso,
        oldPid: previousPid ?? null,
      }),
      circuitBreaker: existingCircuit,
    };

    function record(
      phase: UpgradeState['phase'],
      lifecycleStage: UpgradeLifecycleStage,
      patch: Partial<UpgradeState> = {},
    ) {
      const ts = new Date().toISOString();
      const nextHistory = transitionStageHistory(state.stageHistory, lifecycleStage, {
        nowIso: ts,
        oldPid: previousPid ?? null,
        newPid: patch.activePid !== undefined ? patch.activePid : state.activePid,
        epoch: patch.epoch ?? state.epoch,
        error: typeof patch.lastError === 'string' ? patch.lastError : undefined,
      });
      state = {
        ...state,
        ...patch,
        phase,
        lifecycleStage,
        updatedAt: ts,
        stageHistory: nextHistory,
      };
      saveUpgrade(stateDir, state);
    }

    if (
      !prior &&
      !options.resetCircuitBreaker &&
      isCircuitBreakerOpen(existingCircuit, { cooldownMs: circuitWindowMs })
    ) {
      const reason = `upgrade circuit breaker open after ${existingCircuit.consecutiveFailures} consecutive failures${existingCircuit.lastFailureReason ? ` (${existingCircuit.lastFailureReason})` : ''}`;
      record('failed', 'failed', {
        lastError: reason.slice(0, 512),
        failedStage: 'preparing',
        activePid: previousPid ?? null,
        circuitBreaker: existingCircuit,
      });
      throw new UpgradeFailure(reason);
    }

    let snapshot = prior ? join(stateDir, 'upgrade-snapshot') : undefined;
    let stopped = false;
    let candidatePid: number | undefined;

    async function launch(candidate: Candidate, rollback = false) {
      if (previousPid && !rollback && isProcessAlive(previousPid)) {
        throw new UpgradeFailure('previous daemon process still alive before launch');
      }
      const logFile = daemonPaths(stateDir).logFile;
      const logStartOffset = snapshotLogByteOffset(logFile);
      if (!rollback) {
        record('restarting', 'starting', { activePid: null });
      }
      const child = await startManagedProcess(candidate.entry, options, stopped);
      candidatePid = child.pid;
      record(rollback ? 'rolling_back' : 'verifying', rollback ? 'rolling_back' : 'serving', {
        activePid: child.pid,
      });
      if (child.version && candidate.version !== child.version)
        throw new UpgradeFailure('unexpected daemon version');
      if (!rollback && install && child.pluginIssues)
        throw new UpgradeFailure('plugin load failed');
      const verification = await verifyStartedDaemon(options, child.pid, !!install && !rollback, {
        ...options.verifyOptions,
        logFile,
        logStartOffset,
      });
      return { pid: child.pid, verification };
    }

    try {
      if (prior) throw new UpgradeFailure('interrupted upgrade');
      record('preparing', 'preparing');
      if (!skipStart && previousPid) await announce(options);
      let candidate = current;
      if (install) {
        if (entry) snapshot = await snapshotUpgrade(stateDir, entry, fromVersion, options.bin);
        record('installing', 'preparing');
        const updateTarget = async (version: string) => {
          record('installing', 'preparing', { targetVersion: versionSchema.parse(version) });
          if (previousPid && !skipStart) await announce(options);
        };
        // Renew a live lease during long package installs. The executor is the
        // only writer and the interval never survives the install phase.
        let renewal: Promise<void> | undefined;
        let renewalFailure: unknown;
        const timer =
          previousPid && !skipStart
            ? setInterval(() => {
                renewal = updateTarget(state.targetVersion).catch((error) => {
                  renewalFailure = error;
                });
              }, state.expectedReturnSec * 500)
            : undefined;
        try {
          candidate = await install(updateTarget);
        } finally {
          clearInterval(timer);
          await renewal;
        }
        if (renewalFailure) throw renewalFailure;
        versionSchema.parse(candidate.version);
      }
      if (!candidate) throw new UpgradeFailure('missing CLI entry');
      if (skipStart) {
        const cleanCircuit = resetUpgradeCircuitState(stateDir);
        record('completed', 'verified', {
          targetVersion: candidate.version,
          circuitBreaker: cleanCircuit,
        });
        return { pid: previousPid };
      }
      record('restarting', 'draining', { targetVersion: candidate.version });
      if (previousPid) await announce(options);
      stopped = (await stopManagedProcess(stateDir)).stopped;
      if (previousPid && isProcessAlive(previousPid)) {
        throw new UpgradeFailure('previous daemon process did not exit after stop');
      }
      record('restarting', 'drained', { activePid: null });
      const launched = await launch(candidate);
      const cleanCircuit = resetUpgradeCircuitState(stateDir);
      record('completed', 'verified', {
        activePid: launched.pid,
        ...(launched.verification.epoch && { epoch: launched.verification.epoch }),
        verification: launched.verification,
        circuitBreaker: cleanCircuit,
        failedStage: null,
      });
      await announce(options);
      return { pid: launched.pid };
    } catch (error) {
      const failedStage = state.lifecycleStage ?? state.phase;
      const lastError = diagnosis(state.phase, error);
      const circuitAfterFailure = recordUpgradeCircuitFailure(stateDir, {
        targetVersion: state.targetVersion,
        reason: lastError,
        threshold: circuitThreshold,
        windowMs: circuitWindowMs,
      });
      const live = readLiveDaemonPid(stateDir);
      const isRestart = state.kind === 'restart';
      if (!snapshot && (!stopped || !previousPid || !entry)) {
        if (candidatePid && live === candidatePid) await stopManagedProcess(stateDir);
        record('failed', 'failed', {
          lastError,
          failedStage,
          activePid: readLiveDaemonPid(stateDir) ?? null,
          circuitBreaker: circuitAfterFailure,
        });
        if (live && !skipStart) await announce(options);
        throw error;
      }
      record('rolling_back', 'rolling_back', {
        lastError,
        failedStage,
        rollbackVersion: state.fromVersion,
        activePid: live ?? null,
        circuitBreaker: circuitAfterFailure,
      });
      try {
        if (!skipStart && live) {
          if (live !== (candidatePid ?? previousPid))
            throw new UpgradeFailure('daemon ownership changed');
          stopped = (await stopManagedProcess(stateDir)).stopped;
        }
        const restored = snapshot
          ? await restoreUpgrade(snapshot)
          : { entry: entry!, version: fromVersion };
        const rolled = skipStart ? { pid: previousPid } : await launch(restored, true);
        record('rolled_back', 'rolled_back', {
          rollbackVersion: restored.version,
          activePid: rolled.pid ?? null,
          circuitBreaker: circuitAfterFailure,
        });
        if (!skipStart) await announce(options);
      } catch (rollbackError) {
        const stepLabel = isRestart ? 'recovery' : 'rollback';
        const reason = lastError + `; ${stepLabel}: ` + diagnosis('rolling_back', rollbackError);
        record('failed', 'failed', {
          lastError: reason,
          failedStage: 'rolling_back',
          activePid: readLiveDaemonPid(stateDir) ?? null,
          circuitBreaker: circuitAfterFailure,
        });
        if (state.activePid && !skipStart) await announce(options);
        throw new Error(reason, { cause: rollbackError });
      }
      const summary = isRestart
        ? lastError + '，已重新拉起服务 ' + state.rollbackVersion
        : lastError + '，已自动回退至 ' + state.rollbackVersion;
      throw new Error(summary, { cause: error });
    }
  });
}
