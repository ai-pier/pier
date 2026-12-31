import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { maintenanceExpiry, maintenanceLabel, type DeviceMaintenance } from '@ai-pier/core';

export const versionSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,63}$/);
const versions = {
  fromVersion: versionSchema,
  targetVersion: versionSchema,
  expectedReturnSec: z.number().int().min(1).max(600),
};
export const maintenanceKindSchema = z.enum(['upgrade', 'restart']);
export const maintenanceSchema = z.strictObject({
  ...versions,
  state: z.enum(['upgrading', 'restarting', 'rolled_back', 'failed']),
  kind: maintenanceKindSchema.optional(),
  at: z.iso.datetime(),
  message: z.string().max(256).optional(),
}) satisfies z.ZodType<DeviceMaintenance>;

/** Produce a legacy wire-safe maintenance payload accepted by older Hubs whose schema rejects `kind`. */
export function stripMaintenanceKind(notice: DeviceMaintenance): Omit<DeviceMaintenance, 'kind'> {
  const { kind: _kind, ...legacy } = notice;
  return legacy;
}

/** Tolerant storage reader so forward/legacy maintenance rows never break device listing. */
export function parseStoredMaintenance(raw: string): DeviceMaintenance | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    const strict = maintenanceSchema.safeParse(parsed);
    if (strict.success) return freshNotice(strict.data);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    const projected = maintenanceSchema.safeParse({
      fromVersion: record.fromVersion,
      targetVersion: record.targetVersion,
      expectedReturnSec: record.expectedReturnSec,
      state: record.state,
      ...(maintenanceKindSchema.safeParse(record.kind).success ? { kind: record.kind } : {}),
      at: record.at,
      ...(record.message !== undefined ? { message: record.message } : {}),
    });
    return projected.success ? freshNotice(projected.data) : undefined;
  } catch {
    return undefined;
  }
}

export const upgradeLifecycleStageSchema = z.enum([
  'preparing',
  'draining',
  'drained',
  'starting',
  'serving',
  'verified',
  'rolling_back',
  'rolled_back',
  'failed',
]);

export const upgradeStageEntrySchema = z.strictObject({
  stage: upgradeLifecycleStageSchema,
  startedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().optional(),
  durationMs: z.number().int().min(0).optional(),
  oldPid: z.number().int().positive().nullable().optional(),
  newPid: z.number().int().positive().nullable().optional(),
  epoch: z.string().min(1).max(64).optional(),
  error: z.string().max(512).optional(),
});

export const upgradeVerificationSchema = z.strictObject({
  pidStable: z.boolean(),
  readyzOk: z.boolean(),
  catalogReadable: z.boolean(),
  pluginsOk: z.boolean(),
  stableWindowMs: z.number().int().min(0),
  samples: z.number().int().min(0),
  oomDetected: z.boolean(),
  epoch: z.string().min(1).max(64).optional(),
  brokerPendingUpgrade: z.boolean().optional(),
  failureReason: z.string().max(512).optional(),
});

export const upgradeCircuitBreakerSchema = z.strictObject({
  consecutiveFailures: z.number().int().min(0).max(100),
  tripped: z.boolean(),
  trippedAt: z.iso.datetime().nullable().optional(),
  lastFailureAt: z.iso.datetime().nullable().optional(),
  lastFailureTarget: z.string().max(128).nullable().optional(),
  lastFailureReason: z.string().max(512).nullable().optional(),
});

export const upgradeSchema = z.strictObject({
  ...versions,
  phase: z.enum([
    'preparing',
    'installing',
    'restarting',
    'verifying',
    'rolling_back',
    'rolled_back',
    'failed',
    'completed',
  ]),
  kind: z.enum(['restart', 'upgrade']),
  startedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  lastError: z.string().max(512).nullable(),
  rollbackVersion: versionSchema.nullable(),
  activePid: z.number().int().positive().nullable(),
  operationId: z.string().min(1).max(64).optional(),
  lifecycleStage: upgradeLifecycleStageSchema.optional(),
  previousPid: z.number().int().positive().nullable().optional(),
  epoch: z.string().min(1).max(64).optional(),
  failedStage: z.string().max(64).nullable().optional(),
  stageHistory: z.array(upgradeStageEntrySchema).max(32).optional(),
  verification: upgradeVerificationSchema.optional(),
  circuitBreaker: upgradeCircuitBreakerSchema.optional(),
});
export type UpgradeState = z.infer<typeof upgradeSchema>;

export function readUpgrade(stateDir: string): UpgradeState | undefined {
  try {
    return upgradeSchema.parse(
      JSON.parse(readFileSync(join(stateDir, 'upgrade-state.json'), 'utf8')),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}
export function interruptedUpgrade(stateDir: string) {
  const prior = readUpgrade(stateDir);
  return prior?.kind === 'upgrade' &&
    prior.fromVersion !== 'none' &&
    ['installing', 'restarting', 'verifying', 'rolling_back'].includes(prior.phase)
    ? prior
    : undefined;
}
export function writePrivateJson(path: string, data: unknown) {
  const tmp = path + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600, flush: true });
  renameSync(tmp, path);
}
export function saveUpgrade(stateDir: string, state: UpgradeState) {
  writePrivateJson(join(stateDir, 'upgrade-state.json'), upgradeSchema.parse(state));
}
export function freshNotice(notice: DeviceMaintenance, now = Date.now()) {
  return now < maintenanceExpiry(notice) ? notice : undefined;
}
export function localNotice(stateDir: string, reconnect = false): DeviceMaintenance | undefined {
  const value = readUpgrade(stateDir);
  if (!value || value.phase === 'completed') return;
  if (reconnect && !['preparing', 'installing', 'rolled_back', 'failed'].includes(value.phase))
    return;
  const { fromVersion, targetVersion, expectedReturnSec, phase, kind, updatedAt: at } = value;
  const notice: DeviceMaintenance = {
    fromVersion,
    targetVersion,
    expectedReturnSec,
    at,
    kind,
    state:
      phase === 'rolled_back' || phase === 'failed'
        ? phase
        : kind === 'restart'
          ? 'restarting'
          : 'upgrading',
  };
  return freshNotice({ ...notice, message: maintenanceLabel(notice) });
}
