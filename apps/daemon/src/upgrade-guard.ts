import { setTimeout as delay } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pierDatabase } from '@ai-pier/core/local';
import { openLocalPier } from '@ai-pier/sdk/local';
import { z } from 'zod';
import {
  DEFAULT_LOCAL_DAEMON_PROBE_TIMEOUT_MS,
  isLocalDaemonReachable,
  managedDaemon,
  readLiveDaemonPid,
  startManagedProcess,
  stopManagedProcess,
  withDaemonControl,
  type DaemonOptions,
} from './daemon-control.ts';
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
export const VERIFY_SETTLE_DELAY_MS = 2_000;

export interface VerifyDaemonDeps {
  readPid?: (stateDir: string) => number | undefined;
  isReachable?: (port: number, timeoutMs?: number) => Promise<boolean>;
  fetchPluginDiagnostics?: (signal: AbortSignal) => Promise<unknown>;
  hasDatabase?: (stateDir: string) => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxAttempts?: number;
  probeWindowMs?: number;
  probeTimeoutMs?: number;
  retryDelayMs?: number;
  settleDelayMs?: number;
  diagnosticsTimeoutMs?: number;
}

export async function verifyStartedDaemon(
  options: DaemonOptions,
  pid: number,
  checkPlugins: boolean,
  deps: VerifyDaemonDeps = {},
) {
  const readPid = deps.readPid ?? readLiveDaemonPid;
  const isReachable = deps.isReachable ?? isLocalDaemonReachable;
  const hasDatabase = deps.hasDatabase ?? ((dir: string) => existsSync(join(dir, pierDatabase)));
  const sleep = deps.sleep ?? ((ms: number) => delay(ms));
  const now = deps.now ?? Date.now;
  const maxAttempts = deps.maxAttempts ?? VERIFY_PROBE_MAX_ATTEMPTS;
  const probeWindowMs = deps.probeWindowMs ?? VERIFY_PROBE_WINDOW_MS;
  const probeTimeoutMs = deps.probeTimeoutMs ?? DEFAULT_LOCAL_DAEMON_PROBE_TIMEOUT_MS;
  const retryDelayMs = deps.retryDelayMs ?? VERIFY_PROBE_RETRY_DELAY_MS;
  const settleDelayMs = deps.settleDelayMs ?? VERIFY_SETTLE_DELAY_MS;
  const diagnosticsTimeoutMs = deps.diagnosticsTimeoutMs ?? VERIFY_PLUGINS_DIAGNOSTICS_TIMEOUT_MS;
  const fetchPluginDiagnostics =
    deps.fetchPluginDiagnostics ??
    ((signal: AbortSignal) =>
      client(options).requestJson<unknown>('/api/plugins/diagnostics', { signal }));

  const check = async () => {
    const windowStart = now();
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (readPid(options.stateDir) !== pid) {
        throw new UpgradeFailure('daemon exited during verification');
      }
      const remainingMs = probeWindowMs - (now() - windowStart);
      if (remainingMs <= 0) break;
      const ok = await isReachable(options.port, Math.min(probeTimeoutMs, remainingMs));
      if (ok) return;
      if (readPid(options.stateDir) !== pid) {
        throw new UpgradeFailure('daemon exited during verification');
      }
      if (attempt < maxAttempts) {
        const afterProbeRemaining = probeWindowMs - (now() - windowStart);
        if (afterProbeRemaining <= 0) break;
        await sleep(Math.min(retryDelayMs, afterProbeRemaining));
      }
    }
    throw new UpgradeFailure('health probe /api/access/password/status failed');
  };

  await check();
  if (checkPlugins && hasDatabase(options.stateDir)) {
    const result = await fetchPluginDiagnostics(AbortSignal.timeout(diagnosticsTimeoutMs));
    if (z.object({ failures: z.array(z.unknown()) }).parse(result).failures.length)
      throw new UpgradeFailure('plugin diagnostics failed');
  }
  await sleep(settleDelayMs);
  await check();
}

async function verify(options: DaemonOptions, pid: number, checkPlugins: boolean) {
  return verifyStartedDaemon(options, pid, checkPlugins);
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
    const prior = interruptedUpgrade(stateDir);
    const now = new Date().toISOString();
    let state: UpgradeState = prior ?? {
      kind: install ? 'upgrade' : 'restart',
      phase: 'preparing',
      fromVersion,
      targetVersion: options.targetVersion,
      startedAt: now,
      updatedAt: now,
      expectedReturnSec: 180,
      lastError: null,
      rollbackVersion: null,
      activePid: previousPid ?? null,
    };
    function record(phase: UpgradeState['phase'], patch: Partial<UpgradeState> = {}) {
      state = { ...state, ...patch, phase, updatedAt: new Date().toISOString() };
      saveUpgrade(stateDir, state);
    }
    let snapshot = prior ? join(stateDir, 'upgrade-snapshot') : undefined;
    let stopped = false;
    let candidatePid: number | undefined;
    async function launch(candidate: Candidate, rollback = false) {
      const child = await startManagedProcess(candidate.entry, options, stopped);
      candidatePid = child.pid;
      record(rollback ? 'rolling_back' : 'verifying', { activePid: child.pid });
      if (child.version && candidate.version !== child.version)
        throw new UpgradeFailure('unexpected daemon version');
      if (!rollback && install && child.pluginIssues)
        throw new UpgradeFailure('plugin load failed');
      await verify(options, child.pid, !!install && !rollback);
      return child.pid;
    }
    try {
      if (prior) throw new UpgradeFailure('interrupted upgrade');
      record('preparing');
      if (!skipStart && previousPid) await announce(options);
      let candidate = current;
      if (install) {
        if (entry) snapshot = await snapshotUpgrade(stateDir, entry, fromVersion, options.bin);
        record('installing');
        const updateTarget = async (version: string) => {
          record('installing', { targetVersion: versionSchema.parse(version) });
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
        record('completed', { targetVersion: candidate.version });
        return { pid: previousPid };
      }
      record('restarting', { targetVersion: candidate.version });
      if (previousPid) await announce(options);
      stopped = (await stopManagedProcess(stateDir)).stopped;
      record('restarting', { activePid: null });
      const pid = await launch(candidate);
      record('completed');
      await announce(options);
      return { pid };
    } catch (error) {
      const lastError = diagnosis(state.phase, error);
      const live = readLiveDaemonPid(stateDir);
      const isRestart = state.kind === 'restart';
      if (!snapshot && (!stopped || !previousPid || !entry)) {
        if (candidatePid && live === candidatePid) await stopManagedProcess(stateDir);
        record('failed', { lastError, activePid: readLiveDaemonPid(stateDir) ?? null });
        if (live && !skipStart) await announce(options);
        throw error;
      }
      record('rolling_back', {
        lastError,
        rollbackVersion: state.fromVersion,
        activePid: live ?? null,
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
        const pid = skipStart ? previousPid : await launch(restored, true);
        record('rolled_back', { rollbackVersion: restored.version, activePid: pid ?? null });
        if (!skipStart) await announce(options);
      } catch (rollbackError) {
        const stepLabel = isRestart ? 'recovery' : 'rollback';
        const reason = lastError + `; ${stepLabel}: ` + diagnosis('rolling_back', rollbackError);
        record('failed', { lastError: reason, activePid: readLiveDaemonPid(stateDir) ?? null });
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
