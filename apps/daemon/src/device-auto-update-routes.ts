import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  PierError,
  type AutoUpdateStatus,
  type DeviceAutoUpdateApplyResponse,
  type DeviceAutoUpdateResponse,
} from '@ai-pier/core';
import { z } from 'zod';
import type { AutoUpdateScheduler } from './auto-update-scheduler.ts';
import {
  executeAutoUpdateApply,
  type WireAutoUpdateApplyResult,
} from './device-auto-update-rpc.ts';
import type { ServerContext } from './server.ts';

const checkBodySchema = z.strictObject({}).optional();
const applyBodySchema = z
  .strictObject({
    force: z.boolean().optional(),
  })
  .optional();

const deviceIdParamsSchema = {
  type: 'object',
  required: ['deviceId'],
  properties: {
    deviceId: { type: 'string', minLength: 1, maxLength: 128 },
  },
} as const;

type AuthorizedDeviceTarget =
  | { kind: 'local'; deviceId: string; deviceName: string }
  | { kind: 'remote'; deviceId: string; deviceName: string };

function formatDeviceStatus(
  target: AuthorizedDeviceTarget,
  status: AutoUpdateStatus,
): DeviceAutoUpdateResponse {
  return {
    deviceId: target.deviceId,
    deviceName: target.deviceName,
    version: status.currentVersion,
    ...status,
  };
}

function formatDeviceApplyResult(
  target: AuthorizedDeviceTarget,
  result: WireAutoUpdateApplyResult,
): DeviceAutoUpdateApplyResponse {
  if (result.updating) {
    return {
      deviceId: target.deviceId,
      deviceName: target.deviceName,
      version: result.currentVersion,
      updating: true,
      expectedReturnSec: result.expectedReturnSec,
      targetVersion: result.targetVersion,
      pendingExtensions: result.pendingExtensions,
    };
  }
  return {
    deviceId: target.deviceId,
    deviceName: target.deviceName,
    version: result.currentVersion,
    updating: false,
    reason: result.reason,
    status: result.status,
  };
}

export function registerDeviceAutoUpdateRoutes(
  api: FastifyInstance,
  {
    hub,
    localDeviceId,
    localDeviceName,
    principals,
    shareGrants,
    assetScopedRequests,
    trustedCallers,
    pluginAuthenticated,
    requireAdmin,
    workspaceRestart,
  }: ServerContext,
  scheduler: AutoUpdateScheduler,
): void {
  async function authorizeTarget(
    request: FastifyRequest,
    rawDeviceId: string,
  ): Promise<AuthorizedDeviceTarget> {
    if (shareGrants.has(request)) {
      throw new PierError('share_scope_denied', '外部分享凭证无权访问设备自动更新接口。', 403);
    }
    if (assetScopedRequests.has(request)) {
      throw new PierError('forbidden', '静态资源凭证无权访问设备自动更新接口。', 403);
    }
    const principal = principals.get(request);
    if (!principal) {
      if (trustedCallers.has(request) || pluginAuthenticated.has(request)) {
        throw new PierError('forbidden', '受限会话或插件凭证无权访问设备自动更新接口。', 403);
      }
      throw new PierError('unauthorized', '需要有效的身份认证。', 401);
    }

    const deviceId = rawDeviceId.trim();
    if (!deviceId) {
      throw new PierError('invalid_request', '设备 ID 无效。', 400);
    }

    if (deviceId === localDeviceId) {
      requireAdmin(request);
      return { kind: 'local', deviceId: localDeviceId, deviceName: localDeviceName };
    }

    if (!hub) {
      throw new PierError('device_not_found', '设备不存在或当前服务未启用多设备汇总中心。', 404);
    }

    const device = await hub.store.get(deviceId);
    if (!device) {
      throw new PierError('device_not_found', '设备不存在。', 404);
    }

    if (principal.role === 'admin') {
      return { kind: 'remote', deviceId: device.id, deviceName: device.name };
    }
    if (principal.role === 'user' && device.ownerId === principal.id) {
      return { kind: 'remote', deviceId: device.id, deviceName: device.name };
    }
    throw new PierError('device_access_denied', '无权访问该设备。', 403);
  }

  api.get<{ Params: { deviceId: string } }>(
    '/devices/:deviceId/auto-update',
    { schema: { params: deviceIdParamsSchema } },
    async (request): Promise<DeviceAutoUpdateResponse> => {
      const target = await authorizeTarget(request, request.params.deviceId);
      const status =
        target.kind === 'local'
          ? await scheduler.getStatus()
          : await hub!.deviceAutoUpdateStatus(target.deviceId);
      return formatDeviceStatus(target, status);
    },
  );

  api.post<{ Params: { deviceId: string } }>(
    '/devices/:deviceId/auto-update/check',
    { schema: { params: deviceIdParamsSchema } },
    async (request): Promise<DeviceAutoUpdateResponse> => {
      const target = await authorizeTarget(request, request.params.deviceId);
      const parsed = checkBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new PierError('invalid_request', '检查更新请求参数无效。', 400);
      }
      const status =
        target.kind === 'local'
          ? await scheduler.checkNow()
          : await hub!.checkDeviceAutoUpdate(target.deviceId);
      return formatDeviceStatus(target, status);
    },
  );

  api.post<{ Params: { deviceId: string } }>(
    '/devices/:deviceId/auto-update/apply',
    { schema: { params: deviceIdParamsSchema } },
    async (request, reply) => {
      const target = await authorizeTarget(request, request.params.deviceId);
      const parsed = applyBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new PierError('invalid_request', '立即更新请求参数无效。', 400);
      }
      const force = parsed.data?.force === true;

      if (target.kind === 'local') {
        const execution = await executeAutoUpdateApply(scheduler, workspaceRestart, {
          force,
          onTriggerError: (error) => {
            api.log.error(
              { error: error instanceof Error ? error.message : String(error) },
              'pier.auto_update.apply_trigger_failed',
            );
          },
        });
        const responseBody = formatDeviceApplyResult(
          target,
          execution.payload.updating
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
                status: execution.payload.status,
              },
        );
        if (!execution.applied) {
          return responseBody;
        }
        reply.code(202);
        reply.send(responseBody);
        execution.schedule?.();
        return reply;
      }

      const remoteResult = await hub!.applyDeviceAutoUpdate(target.deviceId, { force });
      const responseBody = formatDeviceApplyResult(target, remoteResult);
      if (remoteResult.updating) {
        reply.code(202);
      }
      return responseBody;
    },
  );
}
