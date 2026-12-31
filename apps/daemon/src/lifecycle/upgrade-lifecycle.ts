import { existsSync, openSync, readFileSync, readSync, closeSync, statSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import { writePrivateJson } from '../upgrade-state.ts';

export const UPGRADE_LIFECYCLE_STAGES = [
  'preparing',
  'draining',
  'drained',
  'starting',
  'serving',
  'verified',
  'rolling_back',
  'rolled_back',
  'failed',
] as const;

export type UpgradeLifecycleStage = (typeof UPGRADE_LIFECYCLE_STAGES)[number];

export interface UpgradeStageEntry {
  readonly stage: UpgradeLifecycleStage;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly durationMs?: number;
  readonly oldPid?: number | null;
  readonly newPid?: number | null;
  readonly epoch?: string;
  readonly error?: string;
}

export interface UpgradeVerificationSummary {
  readonly pidStable: boolean;
  readonly readyzOk: boolean;
  readonly catalogReadable: boolean;
  readonly pluginsOk: boolean;
  readonly stableWindowMs: number;
  readonly samples: number;
  readonly oomDetected: boolean;
  readonly epoch?: string;
  readonly brokerPendingUpgrade?: boolean;
  readonly failureReason?: string;
}

export interface UpgradeCircuitBreakerState {
  readonly consecutiveFailures: number;
  readonly tripped: boolean;
  readonly trippedAt?: string | null;
  readonly lastFailureAt?: string | null;
  readonly lastFailureTarget?: string | null;
  readonly lastFailureReason?: string | null;
}

export const DEFAULT_CIRCUIT_BREAKER_THRESHOLD = 3;
export const DEFAULT_CIRCUIT_BREAKER_WINDOW_MS = 10 * 60_000;
export const DEFAULT_VERIFY_STABILITY_SAMPLE_MS = 250;

const circuitFileSchema = z.strictObject({
  consecutiveFailures: z.number().int().min(0).max(100),
  tripped: z.boolean(),
  trippedAt: z.iso.datetime().nullable().optional(),
  lastFailureAt: z.iso.datetime().nullable().optional(),
  lastFailureTarget: z.string().max(128).nullable().optional(),
  lastFailureReason: z.string().max(512).nullable().optional(),
});

const OOM_LOG_PATTERNS: readonly RegExp[] = [
  /FATAL ERROR:.*Allocation failed/i,
  /JavaScript heap out of memory/i,
  /ERR_WORKER_OUT_OF_MEMORY/i,
  /Reached heap limit Allocation failed/i,
  /Out of memory/i,
];

function circuitFilePath(stateDir: string): string {
  return join(stateDir, 'upgrade-circuit.json');
}

export function readUpgradeCircuitState(stateDir: string): UpgradeCircuitBreakerState {
  const path = circuitFilePath(stateDir);
  if (!existsSync(path)) {
    return { consecutiveFailures: 0, tripped: false };
  }
  try {
    const parsed = circuitFileSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    if (!parsed.success) {
      return { consecutiveFailures: 0, tripped: false };
    }
    return parsed.data;
  } catch {
    return { consecutiveFailures: 0, tripped: false };
  }
}

export function isCircuitBreakerOpen(
  state: UpgradeCircuitBreakerState,
  options: { nowMs?: number; cooldownMs?: number } = {},
): boolean {
  if (!state.tripped) return false;
  const nowMs = options.nowMs ?? Date.now();
  const cooldownMs = options.cooldownMs ?? DEFAULT_CIRCUIT_BREAKER_WINDOW_MS;
  const refIso = state.trippedAt ?? state.lastFailureAt;
  if (!refIso) return true;
  const refMs = Date.parse(refIso);
  if (!Number.isFinite(refMs)) return true;
  return nowMs - refMs < cooldownMs;
}

export function recordUpgradeCircuitFailure(
  stateDir: string,
  input: {
    targetVersion: string;
    reason: string;
    nowMs?: number;
    threshold?: number;
    windowMs?: number;
  },
): UpgradeCircuitBreakerState {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const threshold = Math.max(1, Math.trunc(input.threshold ?? DEFAULT_CIRCUIT_BREAKER_THRESHOLD));
  const windowMs = Math.max(1_000, Math.trunc(input.windowMs ?? DEFAULT_CIRCUIT_BREAKER_WINDOW_MS));
  const prev = readUpgradeCircuitState(stateDir);

  const prevMs = prev.lastFailureAt ? Date.parse(prev.lastFailureAt) : Number.NaN;
  const withinWindow = Number.isFinite(prevMs) && nowMs - prevMs <= windowMs;
  const consecutiveFailures = (withinWindow ? prev.consecutiveFailures : 0) + 1;
  const tripped = consecutiveFailures >= threshold;

  const next: UpgradeCircuitBreakerState = {
    consecutiveFailures,
    tripped,
    trippedAt: tripped
      ? prev.tripped && withinWindow
        ? (prev.trippedAt ?? nowIso)
        : nowIso
      : null,
    lastFailureAt: nowIso,
    lastFailureTarget: input.targetVersion.slice(0, 128),
    lastFailureReason: input.reason.slice(0, 512),
  };
  writePrivateJson(circuitFilePath(stateDir), next);
  return next;
}

export function resetUpgradeCircuitState(stateDir: string): UpgradeCircuitBreakerState {
  const clean: UpgradeCircuitBreakerState = {
    consecutiveFailures: 0,
    tripped: false,
    trippedAt: null,
    lastFailureAt: null,
    lastFailureTarget: null,
    lastFailureReason: null,
  };
  writePrivateJson(circuitFilePath(stateDir), clean);
  return clean;
}

/** Capture the current byte length of a log file before launching a candidate daemon. */
export function snapshotLogByteOffset(logFile: string): number {
  try {
    return statSync(logFile).size;
  } catch {
    return 0;
  }
}

/**
 * Inspect newly written bytes of `daemon.log` since `startOffset` for fatal OOM / crash markers.
 * Reads at most the newest 64 KiB so large logs never cause memory overhead.
 */
export function detectFatalOomInLogSince(logFile: string, startOffset: number): string | undefined {
  let fd: number | undefined;
  try {
    const size = statSync(logFile).size;
    const effectiveStart = startOffset > size ? 0 : Math.max(0, startOffset);
    const bytesToRead = Math.min(64 * 1024, size - effectiveStart);
    if (bytesToRead <= 0) return undefined;
    const readFrom = size - bytesToRead;
    fd = openSync(logFile, 'r');
    const buffer = Buffer.allocUnsafe(bytesToRead);
    const read = readSync(fd, buffer, 0, bytesToRead, readFrom);
    const chunk = buffer.subarray(0, read).toString('utf8');
    for (const pattern of OOM_LOG_PATTERNS) {
      const match = pattern.exec(chunk);
      if (match) return match[0];
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure on transient diagnostic read.
      }
    }
  }
}

export interface ReadyzProbeResult {
  readonly ok: boolean;
  readonly statusCode: number;
  readonly status?: string;
  readonly epoch?: string;
  readonly maintenance: boolean;
  readonly webBuildId?: string;
}

/**
 * Direct loopback `GET /readyz` probe used by `upgrade-guard.ts`.
 * Distinguishes real ready (`200` JSON `{ ok: true, status: 'ready' }` or minimal stub `{}`)
 * from `503` draining/not_ready and extracts the daemon's `X-Pier-Instance-Id` epoch.
 */
export function probeLocalDaemonReadyz(
  port: number,
  timeoutMs = 5_000,
): Promise<ReadyzProbeResult> {
  const effectiveTimeoutMs = Number.isFinite(timeoutMs)
    ? Math.max(1, Math.trunc(timeoutMs))
    : 5_000;
  return new Promise<ReadyzProbeResult>((resolve) => {
    let settled = false;
    const finish = (result: ReadyzProbeResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = httpGet(
      {
        host: '127.0.0.1',
        port,
        path: '/readyz',
        timeout: effectiveTimeoutMs,
        headers: { Accept: 'application/json', 'Cache-Control': 'no-store' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          if (total < 16_384) {
            chunks.push(chunk);
            total += chunk.byteLength;
          }
        });
        res.on('end', () => {
          const statusCode = res.statusCode ?? 0;
          const maintenance = res.headers['x-pier-maintenance'] === '1';
          const rawEpoch = res.headers['x-pier-instance-id'];
          const epoch =
            typeof rawEpoch === 'string' && rawEpoch.trim() ? rawEpoch.trim() : undefined;
          const rawBuild = res.headers['x-pier-web-build'];
          const webBuildId =
            typeof rawBuild === 'string' && rawBuild.trim() ? rawBuild.trim() : undefined;

          if (statusCode !== 200 || maintenance) {
            finish({ ok: false, statusCode, maintenance, epoch, webBuildId });
            return;
          }
          const rawBody = Buffer.concat(chunks).toString('utf8').trim();
          if (!rawBody) {
            finish({ ok: true, statusCode, epoch, maintenance: false, webBuildId });
            return;
          }
          try {
            const parsed: unknown = JSON.parse(rawBody);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              finish({ ok: false, statusCode, maintenance: false, epoch, webBuildId });
              return;
            }
            const record = parsed as { ok?: unknown; status?: unknown };
            if (
              record.ok === false ||
              record.status === 'shutting_down' ||
              record.status === 'not_ready'
            ) {
              finish({
                ok: false,
                statusCode,
                status: typeof record.status === 'string' ? record.status : undefined,
                maintenance: false,
                epoch,
                webBuildId,
              });
              return;
            }
            finish({
              ok: true,
              statusCode,
              status: typeof record.status === 'string' ? record.status : 'ready',
              maintenance: false,
              epoch,
              webBuildId,
            });
          } catch {
            // Non-JSON 200 (e.g. HTML error page) must never pass as ready.
            finish({ ok: false, statusCode, maintenance: false, epoch, webBuildId });
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      finish({ ok: false, statusCode: 0, maintenance: false });
    });
    req.on('error', () => finish({ ok: false, statusCode: 0, maintenance: false }));
  });
}

/**
 * Helper to append or complete entries in `stageHistory` while preserving monotonic order
 * and bounding history length.
 */
export function transitionStageHistory(
  existing: readonly UpgradeStageEntry[] | undefined,
  nextStage: UpgradeLifecycleStage,
  meta: {
    nowIso: string;
    oldPid?: number | null;
    newPid?: number | null;
    epoch?: string;
    error?: string;
  },
): UpgradeStageEntry[] {
  const history = existing ? existing.map((entry) => ({ ...entry })) : [];
  const nowMs = Date.parse(meta.nowIso);

  const last = history.at(-1);
  if (last && last.stage === nextStage) {
    return history.map((entry, idx) =>
      idx === history.length - 1
        ? {
            ...entry,
            ...(meta.oldPid !== undefined && { oldPid: meta.oldPid }),
            ...(meta.newPid !== undefined && { newPid: meta.newPid }),
            ...(meta.epoch !== undefined && { epoch: meta.epoch }),
            ...(meta.error !== undefined && { error: meta.error }),
            ...(nextStage === 'verified' || nextStage === 'failed' || nextStage === 'rolled_back'
              ? {
                  completedAt: meta.nowIso,
                  durationMs: Math.max(0, nowMs - Date.parse(entry.startedAt)),
                }
              : {}),
          }
        : entry,
    );
  }

  if (last && !last.completedAt) {
    const startMs = Date.parse(last.startedAt);
    history[history.length - 1] = {
      ...last,
      completedAt: meta.nowIso,
      durationMs:
        Number.isFinite(startMs) && Number.isFinite(nowMs) ? Math.max(0, nowMs - startMs) : 0,
    };
  }

  const isTerminal =
    nextStage === 'verified' || nextStage === 'failed' || nextStage === 'rolled_back';
  history.push({
    stage: nextStage,
    startedAt: meta.nowIso,
    ...(isTerminal && { completedAt: meta.nowIso, durationMs: 0 }),
    ...(meta.oldPid !== undefined && { oldPid: meta.oldPid }),
    ...(meta.newPid !== undefined && { newPid: meta.newPid }),
    ...(meta.epoch !== undefined && { epoch: meta.epoch }),
    ...(meta.error !== undefined && { error: meta.error }),
  });

  return history.slice(-32);
}
