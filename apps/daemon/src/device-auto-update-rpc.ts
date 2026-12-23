import { PierError, type AutoUpdateApplyResponse, type AutoUpdateStatus } from '@ai-pier/core';
import { z } from 'zod';
import {
  AUTO_UPDATE_DEFAULT_COUNTDOWN_SEC,
  AUTO_UPDATE_MAX_COUNTDOWN_SEC,
  AUTO_UPDATE_MAX_IDLE_GRACE_SEC,
  AUTO_UPDATE_MAX_INTERVAL_MIN,
  AUTO_UPDATE_MAX_SKIPPED_VERSIONS,
  AUTO_UPDATE_MIN_COUNTDOWN_SEC,
  AUTO_UPDATE_MIN_IDLE_GRACE_SEC,
  AUTO_UPDATE_MIN_INTERVAL_MIN,
  autoUpdateModeSchema,
  autoUpdatePhaseSchema,
  pendingExtensionUpdateSchema,
} from './auto-update-config.ts';
import type { AutoUpdateScheduler } from './auto-update-scheduler.ts';
import type { DeviceRequestHandler } from './device-node-requests.ts';
import { versionSchema } from './upgrade-state.ts';
import type { WorkspaceRestartManager } from './workspace-restart.ts';
import type { UplinkPolicyGuard } from './uplink-policy.ts';

const skippedVersionEntrySchema = z
  .string()
  .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9.+_@-]{0,127}$/);

export const autoUpdateIneligibleReasonSchema = z.enum([
  'not_managed_daemon',
  'git_source_workspace',
  'external_database_mode',
  'interrupted_upgrade',
  'control_lock_held',
]);

export const autoUpdateStatusParamsSchema = z.strictObject({});
export const autoUpdateCheckParamsSchema = z.strictObject({});
export const autoUpdateApplyParamsSchema = z.strictObject({
  force: z.boolean().optional(),
});

/**
 * Strict wire schema for `autoUpdate.status` and `autoUpdate.check` responses.
 * Rejects missing fields and unexpected properties so tokens, env vars, or local paths
 * cannot leak across the Hub <-> Node RPC boundary.
 */
export const wireAutoUpdateStatusSchema: z.ZodType<AutoUpdateStatus> = z.strictObject({
  enabled: z.boolean(),
  mode: autoUpdateModeSchema.default('idle'),
  countdownSec: z
    .number()
    .int()
    .min(AUTO_UPDATE_MIN_COUNTDOWN_SEC)
    .max(AUTO_UPDATE_MAX_COUNTDOWN_SEC)
    .default(AUTO_UPDATE_DEFAULT_COUNTDOWN_SEC),
  checkIntervalMin: z
    .number()
    .int()
    .min(AUTO_UPDATE_MIN_INTERVAL_MIN)
    .max(AUTO_UPDATE_MAX_INTERVAL_MIN),
  idleGraceSec: z
    .number()
    .int()
    .min(AUTO_UPDATE_MIN_IDLE_GRACE_SEC)
    .max(AUTO_UPDATE_MAX_IDLE_GRACE_SEC),
  includeExtensions: z.boolean(),
  lastCheckedAt: z.iso.datetime().nullable(),
  lastKnownLatest: versionSchema.nullable(),
  pendingExtensions: z.array(pendingExtensionUpdateSchema).max(64),
  phase: autoUpdatePhaseSchema,
  scheduledApplyAt: z.iso.datetime().nullable().default(null),
  snoozedUntil: z.iso.datetime().nullable().default(null),
  lastAttemptAt: z.iso.datetime().nullable(),
  lastUpgradedAt: z.iso.datetime().nullable(),
  lastUpgradedVersion: versionSchema.nullable(),
  lastConsumedUpgradeKey: z.string().max(256).nullable(),
  lastError: z.string().max(512).nullable(),
  pausedUntil: z.iso.datetime().nullable(),
  skippedVersions: z.array(skippedVersionEntrySchema).max(AUTO_UPDATE_MAX_SKIPPED_VERSIONS),
  currentVersion: versionSchema,
  eligible: z.boolean(),
  ineligibleReason: autoUpdateIneligibleReasonSchema.nullable(),
  ineligibleMessage: z.string().max(512).nullable(),
  canSelfRestart: z.boolean(),
  hasUpdate: z.boolean(),
  expectedReturnSec: z.number().int().min(0).max(3600),
});

export type WireAutoUpdateApplyResult =
  | {
      updating: true;
      currentVersion: string;
      expectedReturnSec: number;
      targetVersion: string | null;
      pendingExtensions: AutoUpdateStatus['pendingExtensions'];
    }
  | {
      updating: false;
      currentVersion: string;
      reason: 'up_to_date' | 'backed_off' | 'daemon_busy';
      status: AutoUpdateStatus;
    };

export const wireAutoUpdateApplyResultSchema: z.ZodType<WireAutoUpdateApplyResult> =
  z.discriminatedUnion('updating', [
    z.strictObject({
      updating: z.literal(true),
      currentVersion: versionSchema,
      expectedReturnSec: z.number().int().min(0).max(3600),
      targetVersion: versionSchema.nullable(),
      pendingExtensions: z.array(pendingExtensionUpdateSchema).max(64),
    }),
    z.strictObject({
      updating: z.literal(false),
      currentVersion: versionSchema,
      reason: z.enum(['up_to_date', 'backed_off', 'daemon_busy']),
      status: wireAutoUpdateStatusSchema,
    }),
  ]);

export interface AutoUpdateApplyExecution {
  applied: boolean;
  currentVersion: string;
  payload: AutoUpdateApplyResponse;
  /** Invoke after writing the HTTP/RPC response so restart handoff runs on next tick. */
  schedule?: () => void;
}

/**
 * Single source of truth for applying an auto-update on a local daemon (used by
 * `/api/system/auto-update/apply`, Hub-local `/api/devices/:localId/auto-update/apply`,
 * and remote Node `autoUpdate.apply` RPC). Never bypasses eligibility, idle, backoff,
 * or restart-claim safety gates.
 */
export async function executeAutoUpdateApply(
  scheduler: AutoUpdateScheduler,
  workspaceRestart: WorkspaceRestartManager | undefined,
  options: { force?: boolean; onTriggerError?: (error: unknown) => void } = {},
): Promise<AutoUpdateApplyExecution> {
  const status = await scheduler.getStatus();
  if (!status.eligible || !status.canSelfRestart) {
    throw new PierError(
      status.ineligibleReason ?? 'auto_update_ineligible',
      status.ineligibleMessage ?? '当前运行方式不支持自动更新与重启。',
      409,
    );
  }

  let prepared;
  try {
    prepared = await scheduler.prepareApply({
      force: options.force === true,
      ...(workspaceRestart ? { onAborted: () => workspaceRestart.releaseClaim() } : {}),
    });
  } catch (error) {
    if (error instanceof PierError) throw error;
    throw new PierError(
      'auto_update_failed',
      error instanceof Error ? error.message : String(error),
      409,
    );
  }

  if (!prepared.applied || !prepared.trigger) {
    if (prepared.reason === 'backed_off') {
      throw new PierError(
        'auto_update_backed_off',
        `上次更新失败正处于退避保护期（至 ${prepared.pausedUntil ?? ''}），如需立即重试请使用强制更新（--force）。`,
        409,
      );
    }
    if (prepared.reason === 'daemon_busy') {
      throw new PierError(
        'daemon_busy',
        '当前有活跃任务或交互流正在运行，暂缓更新重启；如需立即打断请使用强制更新（--force）。',
        409,
      );
    }
    return {
      applied: false,
      currentVersion: status.currentVersion,
      payload: {
        updating: false,
        reason: prepared.reason ?? 'up_to_date',
        status: prepared.status,
      },
    };
  }

  if (workspaceRestart) {
    const claim = await workspaceRestart.claim();
    if (!claim.ok) {
      throw new PierError(claim.code, claim.message, claim.status);
    }
  }

  const trigger = prepared.trigger;
  return {
    applied: true,
    currentVersion: status.currentVersion,
    payload: {
      updating: true,
      expectedReturnSec: prepared.expectedReturnSec,
      targetVersion: prepared.targetVersion,
      pendingExtensions: prepared.pendingExtensions,
    },
    schedule: () => {
      setImmediate(() => {
        const run = workspaceRestart ? workspaceRestart.runCustomTrigger(trigger) : trigger();
        void run.catch((error: unknown) => {
          options.onTriggerError?.(error);
        });
      });
    },
  };
}

export interface NodeAutoUpdateRpcDeps {
  getScheduler(): AutoUpdateScheduler | undefined;
  getWorkspaceRestart(): WorkspaceRestartManager | undefined;
  logError?(error: unknown): void;
  guard?: UplinkPolicyGuard;
}

function requireNodeScheduler(deps: NodeAutoUpdateRpcDeps): AutoUpdateScheduler {
  const scheduler = deps.getScheduler();
  if (!scheduler) {
    throw new PierError('auto_update_unsupported', '当前节点未启用自动更新调度器。', 409);
  }
  return scheduler;
}

function sanitizeStatusForWire(raw: AutoUpdateStatus): AutoUpdateStatus {
  const parsed = wireAutoUpdateStatusSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PierError('auto_update_invalid_state', '节点自动更新状态校验失败。', 500);
  }
  return parsed.data;
}

export function registerDeviceAutoUpdateHandlers(
  serve: DeviceRequestHandler,
  deps: NodeAutoUpdateRpcDeps,
): void {
  serve('autoUpdate.status', autoUpdateStatusParamsSchema, async () => {
    deps.guard?.assertAutoUpdateStatusAllowed();
    return sanitizeStatusForWire(await requireNodeScheduler(deps).getStatus());
  });

  serve('autoUpdate.check', autoUpdateCheckParamsSchema, async () => {
    deps.guard?.assertAutoUpdateCheckAllowed();
    return sanitizeStatusForWire(await requireNodeScheduler(deps).checkNow());
  });

  serve('autoUpdate.apply', autoUpdateApplyParamsSchema, async ({ force }) => {
    deps.guard?.assertAutoUpdateApplyAllowed();
    const scheduler = requireNodeScheduler(deps);
    const execution = await executeAutoUpdateApply(scheduler, deps.getWorkspaceRestart(), {
      force: force === true,
      onTriggerError: deps.logError,
    });
    const wirePayload: WireAutoUpdateApplyResult = execution.payload.updating
      ? {
          updating: true,
          currentVersion: execution.currentVersion,
          expectedReturnSec: execution.payload.expectedReturnSec,
          targetVersion: execution.payload.targetVersion,
          pendingExtensions: execution.payload.pendingExtensions,
        }
      : {
          updating: false,
          currentVersion: execution.currentVersion,
          reason: execution.payload.reason,
          status: sanitizeStatusForWire(execution.payload.status),
        };
    const parsed = wireAutoUpdateApplyResultSchema.safeParse(wirePayload);
    if (!parsed.success) {
      throw new PierError('auto_update_invalid_state', '节点自动更新执行结果校验失败。', 500);
    }
    execution.schedule?.();
    return parsed.data;
  });
}

export interface AutoUpdateRpcHub {
  online(deviceId: string): boolean;
  supportsAutoUpdateRpc(deviceId: string): boolean;
  call<T>(
    id: string,
    method: string,
    params: object,
    registerOperation?: () => void | Promise<void>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T>;
}

const UNSUPPORTED_MESSAGE =
  '目标设备当前版本暂不支持远程自动更新控制，请先在该设备升级 @ai-pier/cli。';

async function invokeDeviceAutoUpdateRpc<T>(
  hub: AutoUpdateRpcHub,
  deviceId: string,
  method: 'autoUpdate.status' | 'autoUpdate.check' | 'autoUpdate.apply',
  params: object,
  responseSchema: z.ZodType<T>,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<T> {
  if (!hub.online(deviceId)) {
    throw new PierError('device_offline', '目标设备当前离线，无法获取或执行自动更新。', 409);
  }
  if (!hub.supportsAutoUpdateRpc(deviceId)) {
    throw new PierError('device_auto_update_unsupported', UNSUPPORTED_MESSAGE, 409);
  }
  let raw: unknown;
  try {
    raw = await hub.call<unknown>(deviceId, method, params, undefined, options);
  } catch (error) {
    if (error instanceof PierError) {
      if (error.code === 'device_offline') {
        throw new PierError('device_offline', '目标设备当前离线，无法获取或执行自动更新。', 409);
      }
      if (error.code === 'method_not_supported') {
        throw new PierError('device_auto_update_unsupported', UNSUPPORTED_MESSAGE, 409);
      }
    }
    throw error;
  }
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PierError('invalid_device_response', '远端设备返回的自动更新响应格式无效。', 502);
  }
  return parsed.data;
}

export function callDeviceAutoUpdateStatus(
  hub: AutoUpdateRpcHub,
  deviceId: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<AutoUpdateStatus> {
  return invokeDeviceAutoUpdateRpc(
    hub,
    deviceId,
    'autoUpdate.status',
    {},
    wireAutoUpdateStatusSchema,
    options,
  );
}

export function callCheckDeviceAutoUpdate(
  hub: AutoUpdateRpcHub,
  deviceId: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<AutoUpdateStatus> {
  return invokeDeviceAutoUpdateRpc(
    hub,
    deviceId,
    'autoUpdate.check',
    {},
    wireAutoUpdateStatusSchema,
    options,
  );
}

export function callApplyDeviceAutoUpdate(
  hub: AutoUpdateRpcHub,
  deviceId: string,
  input: { force?: boolean } = {},
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<WireAutoUpdateApplyResult> {
  const parsedInput = autoUpdateApplyParamsSchema.safeParse(input);
  if (!parsedInput.success) {
    throw new PierError('invalid_request', '远程自动更新参数无效。', 400);
  }
  return invokeDeviceAutoUpdateRpc(
    hub,
    deviceId,
    'autoUpdate.apply',
    { force: parsedInput.data.force === true },
    wireAutoUpdateApplyResultSchema,
    options,
  );
}
