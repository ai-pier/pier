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
export const maintenanceSchema = z.strictObject({
  ...versions,
  state: z.enum(['upgrading', 'restarting', 'rolled_back', 'failed']),
  kind: z.enum(['upgrade', 'restart']).optional(),
  at: z.iso.datetime(),
  message: z.string().max(256).optional(),
}) satisfies z.ZodType<DeviceMaintenance>;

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
