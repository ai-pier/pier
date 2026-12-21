import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError, type AttentionItem } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginPrincipal,
  PluginResourceAction,
} from '@ai-pier/core/plugin';
import { z } from 'zod';
import {
  assetCompositeKey,
  assetScopeSchema,
  deviceTagPattern,
  syncAssetKeyPattern,
  syncAssetKinds,
  syncLimits,
  syncPluginId,
  type DeviceScanResult,
  type SkillPayload,
  type SyncAssetKind,
  type SyncAssetPayload,
  type SyncConflict,
  type SyncConflictResolution,
  type SyncPlan,
  type SyncPlanDeviceReport,
  type SyncPlanItem,
  type SyncPluginOptions,
} from './model.ts';
import type { DeviceApplyOutput, DevicePlanOutput } from './device.ts';
import { runGitOneWayBackup, sanitizeGitBackupConfig, validateGitRemoteUrl } from './git.ts';
import { computeDeviceMergePlan, summarizePlanItems } from './merge.ts';
import { HubSyncStore } from './store.ts';
import { syncTools } from './tools.ts';

interface WorkspaceDeviceInfo {
  id: string;
  name: string;
  role: 'center' | 'node';
  online: boolean;
}

const upsertAssetBodySchema = z.strictObject({
  kind: z.enum(syncAssetKinds),
  key: z.string().regex(syncAssetKeyPattern),
  title: z.string().max(syncLimits.titleChars).optional(),
  payload: z.unknown(),
  scope: assetScopeSchema.optional(),
  expectedRevision: z.number().int().min(0).optional(),
});

const putAssetBodySchema = z.strictObject({
  title: z.string().max(syncLimits.titleChars).optional(),
  payload: z.unknown(),
  scope: assetScopeSchema.optional(),
  expectedRevision: z.number().int().min(0).optional(),
});

const createPlanBodySchema = z.strictObject({
  deviceIds: z.array(z.string().min(1).max(128)).max(64).optional(),
});

const resolveConflictBodySchema = z.strictObject({
  resolution: z.enum(['keep_hub', 'keep_device', 'adopt_device', 'dismiss']),
});

const updateDeviceBodySchema = z
  .strictObject({
    deviceTags: z.array(z.string().regex(deviceTagPattern)).max(syncLimits.maxTags).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((value) => value.deviceTags !== undefined || value.enabled !== undefined, {
    message: '必须至少提供 deviceTags 或 enabled 之一。',
  });

const updateBackupBodySchema = z.strictObject({
  enabled: z.boolean().optional(),
  remoteUrl: z.string().max(2048).optional(),
  branch: z.string().min(1).max(128).optional(),
  autoBackup: z.boolean().optional(),
});

const ADMIN_OWNER_KEY = 'admin:';

function ownerForPrincipal(principal: PluginPrincipal): string {
  return principal.role === 'admin' ? ADMIN_OWNER_KEY : `user:${principal.id}`;
}

function principalIdFromOwnerKey(ownerKey: string): string | undefined {
  return ownerKey.startsWith('user:') ? ownerKey.slice(5) : undefined;
}

function parseKindParam(raw: string): SyncAssetKind {
  if ((syncAssetKinds as readonly string[]).includes(raw)) return raw as SyncAssetKind;
  throw new PierError('invalid_request', `不支持的资产类型：${raw}`, 400);
}

function parseKeyParam(raw: string): string {
  if (!syncAssetKeyPattern.test(raw)) {
    throw new PierError('invalid_request', `非法资产 key：${raw}`, 400);
  }
  return raw;
}

export function registerSyncServer(
  host: PierPluginServerHost,
  options: SyncPluginOptions = {},
): { close(): void } {
  let hubStore: HubSyncStore | undefined;
  let workspaceInfo = host.workspace();

  const syncRoleState = () => {
    if (workspaceInfo.role === 'hub') {
      if (!hubStore) {
        hubStore = new HubSyncStore(host.stateDir);
      }
    } else if (hubStore) {
      hubStore.close();
      hubStore = undefined;
    }
  };
  syncRoleState();

  const unsubscribeWorkspace = host.onWorkspaceChange((next) => {
    workspaceInfo = next;
    syncRoleState();
  });

  const requireHubStore = (): HubSyncStore => {
    workspaceInfo = host.workspace();
    syncRoleState();
    if (workspaceInfo.role !== 'hub' || !hubStore) {
      throw new PierError(
        'sync_hub_inactive',
        '当前实例作为已配对节点运行，同步中心资产库仅在 Hub 端激活。',
        409,
      );
    }
    return hubStore;
  };

  const requirePrincipal = (req: FastifyRequest): PluginPrincipal => {
    const principal = host.getRequestPrincipal(req);
    if (!principal) {
      throw new PierError('forbidden', '此操作仅限已认证用户执行，分享访客无权访问同步配置。', 403);
    }
    return principal;
  };

  const authorize = async (
    req: FastifyRequest,
    action: PluginResourceAction,
    type: string,
    id: string,
    ownerKey: string,
  ) => {
    const principal = requirePrincipal(req);
    if (ownerKey === ADMIN_OWNER_KEY) {
      if (principal.role !== 'admin') {
        throw new PierError('forbidden', '无权访问管理员同步资源。', 403);
      }
      return;
    }
    const realOwnerId = principalIdFromOwnerKey(ownerKey);
    if (!realOwnerId) {
      throw new PierError('forbidden', '同步资源归属标识无效。', 403);
    }
    const ok = await host.authorizeResource(req, action, { type, id, ownerId: realOwnerId });
    if (!ok) {
      throw new PierError('forbidden', '无权访问目标同步资源。', 403);
    }
  };

  const emitSyncEvent = (
    type: string,
    resourceId: string,
    ownerKey: string,
    payload: Record<string, unknown>,
  ) => {
    const realOwnerId = principalIdFromOwnerKey(ownerKey);
    host.emitPluginEvent({
      type,
      resourceId,
      ...(realOwnerId ? { ownerId: realOwnerId } : {}),
      payload,
    });
  };

  const requireAdminPrincipal = (req: FastifyRequest): PluginPrincipal => {
    const principal = requirePrincipal(req);
    if (principal.role !== 'admin') {
      throw new PierError('forbidden', '仅工作区管理员可执行 Hub 本机私有 Git 备份操作。', 403);
    }
    return principal;
  };

  const callDevice = <T = unknown>(
    req: FastifyRequest,
    deviceId: string,
    method: string,
    input?: unknown,
  ): Promise<T> =>
    host.callDevicePlugin<T>(deviceId, syncPluginId, method, input, { request: req });

  const listVisibleWorkspaceDevices = async (
    req: FastifyRequest,
    principal: PluginPrincipal,
  ): Promise<WorkspaceDeviceInfo[]> => {
    const devices = await host.listDevices({ request: req });
    // Strict tenant isolation: admin personal sync vault ONLY includes local Hub + unowned admin nodes,
    // never another tenant's owned device; normal user callers are already scoped to their own devices.
    const visible =
      principal.role === 'admin' ? devices.filter((dev) => dev.local || !dev.ownerId) : devices;
    return visible.map((dev) => ({
      id: dev.id,
      name: dev.name,
      role: dev.local ? 'center' : 'node',
      online: dev.online,
    }));
  };

  for (const tool of syncTools) {
    host.registerAgentTool(tool);
  }

  host.registerAttentionProvider((ctx) => {
    if (workspaceInfo.role !== 'hub' || !hubStore) return [];
    const open = ctx.principal
      ? hubStore.listConflicts(ownerForPrincipal(ctx.principal), { status: 'open' })
      : hubStore.listAllOpenConflicts();
    return open.slice(0, 20).map(
      (conflict): AttentionItem => ({
        id: `plugin:sync:conflict:${conflict.id}`,
        source: 'sync',
        reason: 'sync-conflict',
        severity: 'warning',
        title: `同步冲突：${conflict.kind}/${conflict.key}`,
        summary: `${conflict.reason} · ${conflict.filePath}`,
        at: conflict.createdAt,
        resourceId: conflict.id,
        dismissible: false,
        metadata: {
          deviceId: conflict.deviceId,
          kind: conflict.kind,
          key: conflict.key,
          reason: conflict.reason,
        },
      }),
    );
  });

  const parseBody = <T>(schema: z.ZodType<T>, raw: unknown): T => {
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `请求参数无效：${parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')}`,
        400,
      );
    }
    return parsed.data;
  };

  host.registerRoutes(
    (rawApi) => {
      const api = rawApi as FastifyInstance;

      api.get('/sync/status', async (req) => {
        const principal = requirePrincipal(req);
        const ownerId = ownerForPrincipal(principal);
        await authorize(req, 'read', 'sync-workspace', ownerId, ownerId);

        const ws = host.workspace();
        if (ws.role !== 'hub') {
          return {
            active: false,
            role: ws.role,
            workspaceId: ws.id,
            ...(ws.hubId ? { hubId: ws.hubId } : {}),
            assetsCount: 0,
            openConflictsCount: 0,
            devices: [],
          };
        }
        const store = requireHubStore();
        const assets = store.listAssets(ownerId, { includeDeleted: false });
        const openConflicts = store.listConflicts(ownerId, { status: 'open' });
        const devices = await listVisibleWorkspaceDevices(req, principal);
        const states = new Map(store.listDeviceStates(ownerId).map((s) => [s.deviceId, s]));
        const canManageBackup = principal.role === 'admin';
        const backup = canManageBackup ? store.getGitBackupConfig(ownerId) : undefined;

        return {
          active: true,
          role: ws.role,
          workspaceId: ws.id,
          canManageBackup,
          assetsCount: assets.length,
          assetsByKind: {
            memory: assets.filter((a) => a.kind === 'memory').length,
            skill: assets.filter((a) => a.kind === 'skill').length,
            rule: assets.filter((a) => a.kind === 'rule').length,
            mcp: assets.filter((a) => a.kind === 'mcp').length,
          },
          openConflictsCount: openConflicts.length,
          devices: devices.map((d) => {
            const st = states.get(d.id);
            return {
              id: d.id,
              name: d.name,
              role: d.role,
              online: d.online,
              enabled: st?.enabled !== false,
              os: st?.os,
              deviceTags: st?.deviceTags ?? [],
              lastSyncAt: st?.lastSyncAt,
              lastStatus: st?.lastStatus,
            };
          }),
          ...(backup && {
            backup: {
              enabled: backup.enabled,
              branch: backup.branch,
              autoBackup: backup.autoBackup,
              lastRunAt: backup.lastRunAt,
              lastStatus: backup.lastStatus,
            },
          }),
        };
      });

      api.get<{ Querystring: { kind?: string; includeDeleted?: string } }>(
        '/sync/assets',
        async (req) => {
          const principal = requirePrincipal(req);
          const ownerId = ownerForPrincipal(principal);
          await authorize(req, 'read', 'sync-assets', ownerId, ownerId);
          const store = requireHubStore();
          const kind = req.query.kind ? parseKindParam(req.query.kind) : undefined;
          const includeDeleted =
            req.query.includeDeleted === '1' || req.query.includeDeleted === 'true';
          return { assets: store.listAssets(ownerId, { kind, includeDeleted }) };
        },
      );

      api.post('/sync/assets', async (req) => {
        const principal = requirePrincipal(req);
        const ownerId = ownerForPrincipal(principal);
        const body = parseBody(upsertAssetBodySchema, req.body);
        const resId = `${ownerId}:${body.kind}:${body.key}`;
        await authorize(req, 'write', 'sync-asset', resId, ownerId);
        const store = requireHubStore();
        try {
          const asset = store.upsertAsset({
            ownerId,
            kind: body.kind,
            key: body.key,
            title: body.title,
            payload: body.payload,
            scope: body.scope,
            updatedBy: principal.id,
            expectedRevision: body.expectedRevision,
          });
          emitSyncEvent('asset.updated', asset.id, ownerId, {
            kind: asset.kind,
            key: asset.key,
            revision: asset.revision,
          });
          return { asset };
        } catch (err) {
          if (err instanceof z.ZodError) {
            throw new PierError(
              'invalid_request',
              `资产载荷格式无效：${err.issues.map((i) => i.message).join('; ')}`,
              400,
            );
          }
          throw err;
        }
      });

      api.get<{ Params: { kind: string; key: string } }>('/sync/assets/:kind/:key', async (req) => {
        const principal = requirePrincipal(req);
        const ownerId = ownerForPrincipal(principal);
        const kind = parseKindParam(req.params.kind);
        const key = parseKeyParam(req.params.key);
        await authorize(req, 'read', 'sync-asset', `${ownerId}:${kind}:${key}`, ownerId);
        const store = requireHubStore();
        const asset = store.getAsset(ownerId, kind, key);
        if (!asset) throw new PierError('asset_not_found', '同步资产不存在。', 404);
        return {
          asset,
          revisions: store.getAssetRevisions(ownerId, kind, key),
        };
      });

      api.put<{ Params: { kind: string; key: string } }>('/sync/assets/:kind/:key', async (req) => {
        const principal = requirePrincipal(req);
        const ownerId = ownerForPrincipal(principal);
        const kind = parseKindParam(req.params.kind);
        const key = parseKeyParam(req.params.key);
        const body = parseBody(putAssetBodySchema, req.body);
        await authorize(req, 'write', 'sync-asset', `${ownerId}:${kind}:${key}`, ownerId);
        const store = requireHubStore();
        try {
          const asset = store.upsertAsset({
            ownerId,
            kind,
            key,
            title: body.title,
            payload: body.payload,
            scope: body.scope,
            updatedBy: principal.id,
            expectedRevision: body.expectedRevision,
          });
          emitSyncEvent('asset.updated', asset.id, ownerId, {
            kind: asset.kind,
            key: asset.key,
            revision: asset.revision,
          });
          return { asset };
        } catch (err) {
          if (err instanceof z.ZodError) {
            throw new PierError(
              'invalid_request',
              `资产载荷格式无效：${err.issues.map((i) => i.message).join('; ')}`,
              400,
            );
          }
          throw err;
        }
      });

      api.delete<{ Params: { kind: string; key: string } }>(
        '/sync/assets/:kind/:key',
        async (req) => {
          const principal = requirePrincipal(req);
          const ownerId = ownerForPrincipal(principal);
          const kind = parseKindParam(req.params.kind);
          const key = parseKeyParam(req.params.key);
          await authorize(req, 'write', 'sync-asset', `${ownerId}:${kind}:${key}`, ownerId);
          const store = requireHubStore();
          const deleted = store.deleteAsset(ownerId, kind, key, principal.id);
          if (!deleted) throw new PierError('asset_not_found', '同步资产不存在。', 404);
          emitSyncEvent('asset.deleted', deleted.id, ownerId, {
            kind: deleted.kind,
            key: deleted.key,
            revision: deleted.revision,
          });
          return { deleted: true, asset: deleted };
        },
      );

      api.get<{ Querystring: { probe?: string } }>('/sync/devices', async (req) => {
        const principal = requirePrincipal(req);
        const ownerId = ownerForPrincipal(principal);
        await authorize(req, 'read', 'sync-devices', ownerId, ownerId);
        const store = requireHubStore();
        const visible = await listVisibleWorkspaceDevices(req, principal);
        const states = new Map(store.listDeviceStates(ownerId).map((s) => [s.deviceId, s]));
        const shouldProbe = req.query.probe === '1' || req.query.probe === 'true';

        const devices = [];
        for (const dev of visible) {
          let state = states.get(dev.id);
          let liveStatus: Record<string, unknown> | undefined;
          let probeError: { code: string; message: string } | undefined;

          if (shouldProbe && dev.online) {
            try {
              liveStatus = await callDevice<Record<string, unknown>>(req, dev.id, 'status', {});
              store.upsertDeviceState({
                ownerId,
                deviceId: dev.id,
                name: dev.name,
                os: liveStatus.os as SyncPlanDeviceReport['os'],
                deviceTags: state?.deviceTags ?? [],
                lastStatus: 'online',
                targetsCount: Array.isArray(liveStatus.targets)
                  ? liveStatus.targets.length
                  : undefined,
                unsupportedSources: liveStatus.unsupportedSources as
                  | SyncPlanDeviceReport['unsupportedSources']
                  | undefined,
              });
              state = store.getDeviceState(ownerId, dev.id);
            } catch (err) {
              probeError = {
                code: err instanceof PierError ? err.code : 'device_error',
                message: err instanceof Error ? err.message : String(err),
              };
            }
          }

          devices.push({
            id: dev.id,
            name: dev.name,
            role: dev.role,
            online: dev.online,
            enabled: state?.enabled !== false,
            os: state?.os ?? (liveStatus?.os as string | undefined),
            deviceTags: [
              ...new Set([
                ...(state?.deviceTags ?? []),
                ...((liveStatus?.deviceTags as string[] | undefined) ?? []),
              ]),
            ],
            lastScanAt: state?.lastScanAt,
            lastSyncAt: state?.lastSyncAt,
            lastPlanId: state?.lastPlanId,
            lastStatus: probeError ? probeError.code : state?.lastStatus,
            lastError: probeError ? probeError.message : state?.lastError,
            targetsCount: state?.targetsCount,
            unsupportedSources: state?.unsupportedSources,
            ...(liveStatus ? { live: liveStatus } : {}),
          });
        }
        return { devices };
      });

      api.get<{ Params: { id: string } }>('/sync/devices/:id', async (req) => {
        const principal = requirePrincipal(req);
        const ownerId = ownerForPrincipal(principal);
        const deviceId = req.params.id;
        await authorize(req, 'read', 'sync-device', `${ownerId}:${deviceId}`, ownerId);
        const store = requireHubStore();
        const visible = await listVisibleWorkspaceDevices(req, principal);
        const dev = visible.find((d) => d.id === deviceId);
        if (!dev) {
          throw new PierError('device_not_found', '设备不存在或无权访问。', 404);
        }

        let live: Record<string, unknown> | undefined;
        let error: { code: string; message: string } | undefined;
        if (dev.online) {
          try {
            live = await callDevice<Record<string, unknown>>(req, dev.id, 'status', {});
          } catch (err) {
            error = {
              code: err instanceof PierError ? err.code : 'device_error',
              message: err instanceof Error ? err.message : String(err),
            };
          }
        }
        const state = store.getDeviceState(ownerId, dev.id);
        return {
          device: {
            id: dev.id,
            name: dev.name,
            role: dev.role,
            online: dev.online,
            enabled: state?.enabled !== false,
            state: state ?? null,
            ...(live ? { live } : {}),
            ...(error ? { error } : {}),
          },
        };
      });

      api.patch<{ Params: { id: string } }>('/sync/devices/:id', async (req) => {
        const principal = requirePrincipal(req);
        const ownerId = ownerForPrincipal(principal);
        const deviceId = req.params.id;
        const body = parseBody(updateDeviceBodySchema, req.body);
        await authorize(req, 'write', 'sync-device', `${ownerId}:${deviceId}`, ownerId);
        const store = requireHubStore();
        const visible = await listVisibleWorkspaceDevices(req, principal);
        const dev = visible.find((d) => d.id === deviceId);
        if (!dev) {
          throw new PierError('device_not_found', '设备不存在或无权访问。', 404);
        }
        const existing = store.getDeviceState(ownerId, deviceId);
        const prevEnabled = existing?.enabled !== false;
        const nextEnabled = body.enabled ?? prevEnabled;
        store.upsertDeviceState({
          ownerId,
          deviceId,
          name: dev.name,
          os: existing?.os,
          enabled: nextEnabled,
          deviceTags:
            body.deviceTags !== undefined
              ? [...new Set(body.deviceTags)].sort()
              : (existing?.deviceTags ?? []),
        });
        if (body.enabled !== undefined && nextEnabled !== prevEnabled) {
          store.invalidatePendingPlansForDevice(ownerId, deviceId);
        }
        return { state: store.getDeviceState(ownerId, deviceId) };
      });

      api.get('/sync/plans', async (req) => {
        const principal = requirePrincipal(req);
        const ownerId = ownerForPrincipal(principal);
        await authorize(req, 'read', 'sync-plans', ownerId, ownerId);
        const store = requireHubStore();
        return { plans: store.listPlans(ownerId, 30) };
      });

      api.get<{ Params: { id: string } }>('/sync/plans/:id', async (req) => {
        const principal = requirePrincipal(req);
        const store = requireHubStore();
        const plan = store.getPlan(req.params.id);
        if (!plan) throw new PierError('plan_not_found', '同步计划不存在。', 404);
        await authorize(req, 'read', 'sync-plan', plan.id, plan.ownerId);
        return { plan };
      });

      api.post('/sync/plans', async (req) => {
        const principal = requirePrincipal(req);
        const ownerId = ownerForPrincipal(principal);
        const body = req.body ? parseBody(createPlanBodySchema, req.body) : {};
        await authorize(req, 'write', 'sync-plans', ownerId, ownerId);
        const store = requireHubStore();

        const visible = await listVisibleWorkspaceDevices(req, principal);
        const requestedIds = body.deviceIds?.length ? new Set(body.deviceIds) : null;
        const targetDevices = requestedIds
          ? visible.filter((d) => requestedIds.has(d.id))
          : visible;

        if (requestedIds) {
          for (const id of requestedIds) {
            if (!visible.some((d) => d.id === id)) {
              throw new PierError('device_access_denied', `无权访问或未找到设备 ${id}。`, 403);
            }
          }
        }

        const hubAssets = store.listAssets(ownerId, { includeDeleted: true });
        const knownAssets = hubAssets.map((a) => ({ kind: a.kind, key: a.key }));
        const expectedHubRevisions = store.getHubRevisionMap(ownerId);
        const expectedHubDeviceTags: Record<string, string[]> = {};
        const expectedHubDeviceEnabled: Record<string, boolean> = {};
        const expectedDeviceFileHashes: Record<string, Record<string, string>> = {};
        const expectedDeviceConfigHashes: Record<string, string> = {};
        const deviceReports: SyncPlanDeviceReport[] = [];
        const allItems: SyncPlanItem[] = [];
        const workspaceId = host.workspace().id;

        for (const dev of targetDevices) {
          const initialEnabled = store.getDeviceState(ownerId, dev.id)?.enabled !== false;
          expectedHubDeviceEnabled[dev.id] = initialEnabled;
          if (!initialEnabled) {
            deviceReports.push({
              deviceId: dev.id,
              name: dev.name,
              online: dev.online,
              status: 'disabled',
              errorCode: 'device_disabled',
              errorMessage: '该设备已停用同步，跳过本次计划生成。',
            });
            continue;
          }
          if (!dev.online) {
            deviceReports.push({
              deviceId: dev.id,
              name: dev.name,
              online: false,
              status: 'offline',
              errorCode: 'device_offline',
              errorMessage: '设备当前离线，跳过本次计划生成。',
            });
            continue;
          }

          try {
            const scan = await callDevice<DeviceScanResult>(req, dev.id, 'scan', {
              workspaceId,
              ownerKey: ownerId,
              knownAssets,
            });
            const prevState = store.getDeviceState(ownerId, dev.id);
            const hubDeviceTags = [...new Set(prevState?.deviceTags ?? [])].sort();
            const mergedTags = [...new Set([...scan.deviceTags, ...hubDeviceTags])].sort();

            store.upsertDeviceState({
              ownerId,
              deviceId: dev.id,
              name: dev.name,
              os: scan.os,
              deviceTags: hubDeviceTags,
              lastScanAt: scan.scannedAt,
              lastStatus: 'scanned',
              targetsCount: scan.targets.length,
              unsupportedSources: scan.unsupportedSources,
            });

            const rawItems = computeDeviceMergePlan({
              deviceId: dev.id,
              scan,
              hubAssets,
              extraDeviceTags: hubDeviceTags,
            });

            const planned = await callDevice<DevicePlanOutput>(req, dev.id, 'plan', {
              workspaceId,
              ownerKey: ownerId,
              items: rawItems,
            });

            // Never overwrite scan hashes with drifted plan hashes! If any common path or device config changed between scan & plan, abort as plan_stale.
            if (planned.deviceConfigHash !== scan.deviceConfigHash) {
              throw new PierError(
                'plan_stale',
                `设备 ${dev.name} 的本机同步配置在扫描与预览之间发生变更，请重新生成计划。`,
                409,
              );
            }
            for (const [path, planHash] of Object.entries(planned.fileHashes)) {
              if (Object.hasOwn(scan.fileHashes, path) && scan.fileHashes[path] !== planHash) {
                throw new PierError(
                  'plan_stale',
                  `设备 ${dev.name} 的文件 ${path} 在扫描与预览之间发生变更，请重新生成计划。`,
                  409,
                );
              }
            }

            const latestDeviceState = store.getDeviceState(ownerId, dev.id);
            if (latestDeviceState?.enabled === false) {
              throw new PierError(
                'plan_stale',
                `设备 ${dev.name} 在扫描与预览期间已停用同步，请重新生成计划。`,
                409,
              );
            }
            const latestHubTags = [...new Set(latestDeviceState?.deviceTags ?? [])].sort();
            if (
              latestHubTags.length !== hubDeviceTags.length ||
              latestHubTags.some((tag, idx) => tag !== hubDeviceTags[idx])
            ) {
              throw new PierError(
                'plan_stale',
                `设备 ${dev.name} 的 Hub 标签在扫描与预览之间发生变更，请重新生成计划。`,
                409,
              );
            }

            expectedHubDeviceTags[dev.id] = hubDeviceTags;
            expectedDeviceFileHashes[dev.id] = {
              ...scan.fileHashes,
              ...planned.fileHashes,
            };
            expectedDeviceConfigHashes[dev.id] = scan.deviceConfigHash;
            allItems.push(...planned.items);
            deviceReports.push({
              deviceId: dev.id,
              name: dev.name,
              online: true,
              os: scan.os,
              deviceTags: mergedTags,
              status: 'ready',
              unsupportedSources: scan.unsupportedSources,
            });
          } catch (err) {
            if (err instanceof PierError && err.code === 'plan_stale') {
              throw err;
            }
            const code = err instanceof PierError ? err.code : 'device_error';
            const status: SyncPlanDeviceReport['status'] =
              code === 'device_offline'
                ? 'offline'
                : code === 'node_upgrade_required'
                  ? 'node_upgrade_required'
                  : code === 'plugin_unavailable'
                    ? 'plugin_unavailable'
                    : 'error';
            deviceReports.push({
              deviceId: dev.id,
              name: dev.name,
              online: dev.online,
              status,
              errorCode: code,
              errorMessage: err instanceof Error ? err.message : String(err),
            });
          }
        }

        // Guard against simultaneous divergent pulls/deletes for the same asset across multiple devices
        const pullByAsset = new Map<string, SyncPlanItem[]>();
        for (const item of allItems) {
          if (item.action === 'pull_to_hub' || item.action === 'delete_on_hub') {
            const comp = assetCompositeKey(item.kind, item.key);
            const list = pullByAsset.get(comp) ?? [];
            list.push(item);
            pullByAsset.set(comp, list);
          }
        }
        for (const itemsForAsset of pullByAsset.values()) {
          if (itemsForAsset.length <= 1) continue;
          const uniqueOutcomes = new Set(
            itemsForAsset.map((i) => `${i.action}:${i.localHash ?? 'deleted'}`),
          );
          if (uniqueOutcomes.size > 1) {
            for (const item of itemsForAsset) {
              const wasDelete = item.action === 'delete_on_hub';
              item.action = 'conflict';
              item.conflictReason = wasDelete ? 'local_deleted_hub_modified' : 'both_modified';
              item.reason = wasDelete
                ? '本设备删除了该资产，但其他设备同时修改了同一资产，已转为冲突副本保护。'
                : '多台设备同时修改了同一资产且内容不一致，已转为冲突副本保护。';
            }
          }
        }

        const now = Date.now();
        const plan: SyncPlan = {
          id: randomUUID(),
          ownerId,
          status: 'pending',
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + syncLimits.planTtlMs).toISOString(),
          devices: deviceReports,
          items: allItems,
          summary: summarizePlanItems(allItems),
          expectedHubRevisions,
          expectedHubDeviceTags,
          expectedHubDeviceEnabled,
          expectedDeviceFileHashes,
          expectedDeviceConfigHashes,
        };
        store.savePlan(plan);
        return { plan };
      });

      api.post<{ Params: { id: string } }>('/sync/plans/:id/apply', async (req) => {
        const principal = requirePrincipal(req);
        const store = requireHubStore();
        const plan = store.getPlan(req.params.id);
        if (!plan) throw new PierError('plan_not_found', '同步计划不存在。', 404);
        await authorize(req, 'write', 'sync-plan', plan.id, plan.ownerId);

        if (plan.status === 'applied') {
          throw new PierError('plan_already_applied', '该同步计划已执行完成。', 409);
        }
        if (plan.status === 'stale') {
          throw new PierError('plan_stale', '该同步计划已过期，请重新生成预览。', 409);
        }
        if (Date.parse(plan.expiresAt) <= Date.now()) {
          store.updatePlanStatus(plan.id, 'expired');
          throw new PierError('plan_stale', '该同步计划已超时，请重新生成预览。', 409);
        }

        const verifyHubRevisions = () => {
          const latestPlan = store.getPlan(plan.id);
          if (!latestPlan || latestPlan.status !== 'pending') {
            throw new PierError(
              'plan_stale',
              '同步计划在执行前已失效，已中止应用，请重新生成同步计划。',
              409,
            );
          }
          const currentRevs = store.getHubRevisionMap(plan.ownerId);
          const allKeys = new Set([
            ...Object.keys(plan.expectedHubRevisions),
            ...Object.keys(currentRevs),
          ]);
          for (const k of allKeys) {
            if ((plan.expectedHubRevisions[k] ?? 0) !== (currentRevs[k] ?? 0)) {
              store.updatePlanStatus(plan.id, 'stale');
              throw new PierError(
                'plan_stale',
                `Hub 资产 ${k} 在预览后版本已变更，已中止应用，请重新生成同步计划。`,
                409,
              );
            }
          }
          for (const [deviceId, expectedTags] of Object.entries(plan.expectedHubDeviceTags ?? {})) {
            const currentTags = [
              ...new Set(store.getDeviceState(plan.ownerId, deviceId)?.deviceTags ?? []),
            ].sort();
            const normalizedExpected = [...new Set(expectedTags)].sort();
            if (
              currentTags.length !== normalizedExpected.length ||
              currentTags.some((tag, idx) => tag !== normalizedExpected[idx])
            ) {
              store.updatePlanStatus(plan.id, 'stale');
              throw new PierError(
                'plan_stale',
                `设备 ${deviceId} 的 Hub 标签在预览后已变更，已中止应用，请重新生成同步计划。`,
                409,
              );
            }
          }
          for (const [deviceId, expectedEnabled] of Object.entries(
            plan.expectedHubDeviceEnabled ?? {},
          )) {
            const currentEnabled = store.getDeviceState(plan.ownerId, deviceId)?.enabled !== false;
            if (currentEnabled !== expectedEnabled) {
              store.updatePlanStatus(plan.id, 'stale');
              throw new PierError(
                'plan_stale',
                `设备 ${deviceId} 的同步启停状态在预览后已变更，已中止应用，请重新生成同步计划。`,
                409,
              );
            }
          }
          for (const dev of plan.devices) {
            if (
              dev.status === 'ready' &&
              store.getDeviceState(plan.ownerId, dev.deviceId)?.enabled === false
            ) {
              store.updatePlanStatus(plan.id, 'stale');
              throw new PierError(
                'plan_stale',
                `设备 ${dev.name ?? dev.deviceId} 已停用同步，已中止应用旧计划，请重新生成同步计划。`,
                409,
              );
            }
          }
        };

        // Phase 1: Re-verify Hub asset revisions
        verifyHubRevisions();

        const workspaceId = host.workspace().id;
        const readyDevices = plan.devices.filter((d) => d.status === 'ready');

        // Phase 2: Read-only pre-flight verification across ALL participating devices BEFORE writing to any device!
        for (const dev of readyDevices) {
          const expectedHashes = plan.expectedDeviceFileHashes[dev.deviceId] ?? {};
          const expectedConfigHash = plan.expectedDeviceConfigHashes?.[dev.deviceId];
          try {
            await callDevice(req, dev.deviceId, 'verify', {
              workspaceId,
              ownerKey: plan.ownerId,
              expectedFileHashes: expectedHashes,
              expectedDeviceConfigHash: expectedConfigHash,
            });
          } catch (err) {
            if (err instanceof PierError && err.code === 'plan_stale') {
              store.updatePlanStatus(plan.id, 'stale');
            }
            throw err;
          }
        }

        // Phase 3: Re-verify Hub revisions and commit Device -> Hub mutations with strict expectedRevision BEFORE mutating device files!
        verifyHubRevisions();
        const committedRevisions = new Map<
          string,
          { revision: number; contentHash: string; deleted: boolean }
        >();
        const baselineUpdatesByDevice = new Map<
          string,
          Array<{
            targetKey: string;
            kind: SyncAssetKind;
            key: string;
            baseRevision: number;
            baseHash: string;
            baseDeleted: boolean;
            filePath: string;
            markManaged: boolean;
          }>
        >();

        for (const item of plan.items) {
          if (item.action !== 'pull_to_hub' && item.action !== 'delete_on_hub') continue;
          const comp = assetCompositeKey(item.kind, item.key);
          const expectedRev = plan.expectedHubRevisions[comp] ?? 0;
          let committed = committedRevisions.get(comp);
          if (!committed) {
            try {
              if (item.action === 'pull_to_hub' && item.localPayload) {
                const existing = store.getAsset(plan.ownerId, item.kind, item.key);
                const updated = store.upsertAsset({
                  ownerId: plan.ownerId,
                  kind: item.kind,
                  key: item.key,
                  title: existing?.title ?? item.key,
                  payload: item.localPayload,
                  scope: existing?.scope,
                  updatedBy: `device:${item.deviceId}`,
                  expectedRevision: expectedRev,
                });
                committed = {
                  revision: updated.revision,
                  contentHash: updated.contentHash,
                  deleted: false,
                };
              } else if (item.action === 'delete_on_hub') {
                const del = store.deleteAsset(
                  plan.ownerId,
                  item.kind,
                  item.key,
                  `device:${item.deviceId}`,
                  expectedRev,
                );
                committed = {
                  revision: del?.revision ?? expectedRev + 1,
                  contentHash: '',
                  deleted: true,
                };
              }
            } catch (err) {
              if (err instanceof PierError && err.code === 'revision_conflict') {
                store.updatePlanStatus(plan.id, 'stale');
                throw new PierError(
                  'plan_stale',
                  `Hub 资产 ${comp} 在应用期间发生并发变更，已中止应用，请重新生成同步计划。`,
                  409,
                );
              }
              throw err;
            }
            if (committed) committedRevisions.set(comp, committed);
          }

          if (committed) {
            const list = baselineUpdatesByDevice.get(item.deviceId) ?? [];
            list.push({
              targetKey: item.targetKey,
              kind: item.kind,
              key: item.key,
              baseRevision: committed.revision,
              baseHash: committed.contentHash,
              baseDeleted: committed.deleted,
              filePath: item.filePath,
              markManaged: !committed.deleted,
            });
            baselineUpdatesByDevice.set(item.deviceId, list);
          }
        }

        // Phase 4: Execute device-side writes & conflict copies across ready devices
        const itemsByDevice = new Map<string, SyncPlanItem[]>();
        for (const item of plan.items) {
          const list = itemsByDevice.get(item.deviceId) ?? [];
          list.push(item);
          itemsByDevice.set(item.deviceId, list);
        }

        const createdSnapshots = [];
        const createdConflicts: SyncConflict[] = [];
        const appliedDevices: string[] = [];
        const skippedDisabledDevices: string[] = [];

        for (const dev of readyDevices) {
          // Real-time re-check right before writing to each device so pausing device B
          // while device A is applying NEVER writes to device B.
          const livePlan = store.getPlan(plan.id);
          const liveDeviceState = store.getDeviceState(plan.ownerId, dev.deviceId);
          if (liveDeviceState?.enabled === false || livePlan?.status === 'stale') {
            store.updatePlanStatus(plan.id, 'stale');
            baselineUpdatesByDevice.delete(dev.deviceId);
            skippedDisabledDevices.push(dev.deviceId);
            continue;
          }

          const devItems = itemsByDevice.get(dev.deviceId) ?? [];
          const expectedHashes = plan.expectedDeviceFileHashes[dev.deviceId] ?? {};
          const expectedConfigHash = plan.expectedDeviceConfigHashes?.[dev.deviceId];
          try {
            const applied = await callDevice<DeviceApplyOutput>(req, dev.deviceId, 'apply', {
              workspaceId,
              ownerKey: plan.ownerId,
              planId: plan.id,
              expectedFileHashes: expectedHashes,
              expectedDeviceConfigHash: expectedConfigHash,
              items: devItems,
            });
            appliedDevices.push(dev.deviceId);
            for (const snap of applied.snapshots) {
              const hubSnap = {
                id: snap.id,
                ownerId: plan.ownerId,
                planId: plan.id,
                deviceId: dev.deviceId,
                targetKey: snap.targetKey,
                filePath: snap.filePath,
                kind: snap.kind,
                summary: snap.summary,
                createdAt: snap.createdAt,
              };
              store.insertSnapshot(hubSnap);
              createdSnapshots.push(hubSnap);
            }
            for (const it of devItems) {
              if (it.action !== 'conflict') continue;
              const conflict: SyncConflict = {
                id: randomUUID(),
                ownerId: plan.ownerId,
                planId: plan.id,
                deviceId: dev.deviceId,
                targetKey: it.targetKey,
                runtimeIds: [...it.runtimeIds],
                kind: it.kind,
                key: it.key,
                filePath: it.filePath,
                reason: it.conflictReason ?? 'both_modified',
                status: 'open',
                hubRevision: it.hubRevision ?? 0,
                hubHash: it.hubHash ?? null,
                hubPayload: it.payload ?? null,
                localHash: it.localHash ?? null,
                localPayload: it.localPayload ?? null,
                conflictCopyPath: applied.conflictCopies[it.id],
                createdAt: new Date().toISOString(),
              };
              store.insertConflict(conflict);
              createdConflicts.push(conflict);
              emitSyncEvent('conflict.opened', conflict.id, plan.ownerId, {
                deviceId: conflict.deviceId,
                kind: conflict.kind,
                key: conflict.key,
                reason: conflict.reason,
              });
            }
          } catch (err) {
            if (err instanceof PierError && err.code === 'plan_stale') {
              store.updatePlanStatus(plan.id, 'stale');
            }
            throw err;
          }
        }

        if (skippedDisabledDevices.length > 0 || store.getPlan(plan.id)?.status === 'stale') {
          for (const [devId, updates] of baselineUpdatesByDevice.entries()) {
            if (!appliedDevices.includes(devId)) continue;
            if (store.getDeviceState(plan.ownerId, devId)?.enabled === false) continue;
            await callDevice(req, devId, 'commitBaselines', {
              workspaceId,
              ownerKey: plan.ownerId,
              updates,
            });
          }
          store.updatePlanStatus(plan.id, 'stale');
          throw new PierError(
            'plan_stale',
            skippedDisabledDevices.length > 0
              ? `部分设备（${skippedDisabledDevices.join(', ')}）在应用期间被暂停或计划已失效，已跳过写入，请重新生成同步计划。`
              : '同步计划在应用期间被标记为失效（设备启停状态已变更），请重新生成同步计划。',
            409,
            undefined,
            {
              partial: appliedDevices.length > 0,
              appliedDevices,
              skippedDevices: skippedDisabledDevices,
              snapshotsCount: createdSnapshots.length,
              conflictsCount: createdConflicts.length,
            },
          );
        }

        for (const [devId, updates] of baselineUpdatesByDevice.entries()) {
          await callDevice(req, devId, 'commitBaselines', {
            workspaceId,
            ownerKey: plan.ownerId,
            updates,
          });
        }

        const appliedAt = new Date().toISOString();
        store.updatePlanStatus(plan.id, 'applied', appliedAt);
        for (const dev of readyDevices) {
          const prevState = store.getDeviceState(plan.ownerId, dev.deviceId);
          store.upsertDeviceState({
            ownerId: plan.ownerId,
            deviceId: dev.deviceId,
            name: dev.name,
            os: dev.os,
            deviceTags: prevState?.deviceTags ?? [],
            lastSyncAt: appliedAt,
            lastPlanId: plan.id,
            lastStatus: createdConflicts.some((c) => c.deviceId === dev.deviceId)
              ? 'conflict'
              : 'synced',
          });
        }

        emitSyncEvent('plan.applied', plan.id, plan.ownerId, {
          planId: plan.id,
          snapshots: createdSnapshots.length,
          conflicts: createdConflicts.length,
        });

        // 4. Optional non-blocking Git one-way backup (admin Hub vault only; never fails apply!)
        let backupResult;
        if (principal.role === 'admin' && plan.ownerId === ADMIN_OWNER_KEY) {
          const backupCfg = store.getGitBackupConfig(plan.ownerId);
          if (backupCfg.enabled && backupCfg.autoBackup) {
            backupResult = await runGitOneWayBackup({
              stateDir: host.stateDir,
              store,
              ownerId: plan.ownerId,
              env: options.env,
            });
            if (backupResult.status === 'failed') {
              host.log('warn', 'pier.sync.git_backup_failed', {
                ownerId: plan.ownerId,
                error: backupResult.error,
              });
            }
          }
        }

        return {
          plan: store.getPlan(plan.id),
          snapshots: createdSnapshots,
          conflicts: createdConflicts,
          ...(backupResult ? { backup: backupResult } : {}),
        };
      });

      api.get<{ Querystring: { status?: string } }>('/sync/conflicts', async (req) => {
        const principal = requirePrincipal(req);
        const ownerId = ownerForPrincipal(principal);
        await authorize(req, 'read', 'sync-conflicts', ownerId, ownerId);
        const store = requireHubStore();
        const status =
          req.query.status === 'open' || req.query.status === 'resolved'
            ? req.query.status
            : undefined;
        return { conflicts: store.listConflicts(ownerId, { status }) };
      });

      api.post<{ Params: { id: string } }>('/sync/conflicts/:id/resolve', async (req) => {
        const principal = requirePrincipal(req);
        const body = parseBody(resolveConflictBodySchema, req.body);
        const store = requireHubStore();
        const conflict = store.getConflict(req.params.id);
        if (!conflict) throw new PierError('conflict_not_found', '同步冲突不存在。', 404);
        await authorize(req, 'write', 'sync-conflict', conflict.id, conflict.ownerId);
        if (conflict.status === 'resolved') {
          throw new PierError('conflict_already_resolved', '该冲突已解决。', 409);
        }

        const resolution: SyncConflictResolution = body.resolution;
        const workspaceId = host.workspace().id;
        let updatedAsset;

        if (resolution === 'keep_device' || resolution === 'adopt_device') {
          // Verify target device is online & bound to this owner BEFORE mutating Hub
          // so an offline device never leaves Hub updated with an unresolved conflict.
          await callDevice(req, conflict.deviceId, 'verify', {
            workspaceId,
            ownerKey: conflict.ownerId,
            expectedFileHashes: {},
          });

          let payloadToAdopt: SyncAssetPayload | null | undefined = conflict.localPayload;
          // For unmanaged collisions, scan intentionally omits raw content; read & secret-scan on explicit adoption!
          if (!payloadToAdopt && conflict.reason === 'unmanaged_collision') {
            const readRes = await callDevice<{
              payload: SyncAssetPayload;
              contentHash: string;
            }>(req, conflict.deviceId, 'readUnmanagedForAdopt', {
              workspaceId,
              ownerKey: conflict.ownerId,
              targetKey: conflict.targetKey,
              kind: conflict.kind,
              key: conflict.key,
            });
            payloadToAdopt = readRes.payload;
          }

          if (payloadToAdopt) {
            const existing = store.getAsset(conflict.ownerId, conflict.kind, conflict.key);
            updatedAsset = store.upsertAsset({
              ownerId: conflict.ownerId,
              kind: conflict.kind,
              key: conflict.key,
              title: existing?.title ?? conflict.key,
              payload: payloadToAdopt,
              scope: existing?.scope,
              updatedBy: principal.id,
              expectedRevision: conflict.hubRevision,
            });
            const skillFiles =
              conflict.kind === 'skill'
                ? (payloadToAdopt as SkillPayload).files.map((f) => f.path)
                : undefined;
            const adoptMarkdownPayload =
              conflict.reason === 'unmanaged_collision' &&
              (conflict.kind === 'memory' || conflict.kind === 'rule')
                ? (payloadToAdopt as { title?: string; content: string })
                : undefined;
            const commitRes = await callDevice<{
              ok: boolean;
              snapshots?: Array<{
                id: string;
                targetKey: string;
                filePath: string;
                kind: string;
                summary: string;
                createdAt: string;
              }>;
            }>(req, conflict.deviceId, 'commitBaselines', {
              workspaceId,
              ownerKey: conflict.ownerId,
              planId: conflict.planId,
              updates: [
                {
                  targetKey: conflict.targetKey,
                  kind: conflict.kind,
                  key: conflict.key,
                  baseRevision: updatedAsset.revision,
                  baseHash: updatedAsset.contentHash,
                  baseDeleted: false,
                  filePath: conflict.filePath,
                  markManaged: true,
                  ...(skillFiles ? { skillFiles } : {}),
                  ...(adoptMarkdownPayload ? { adoptMarkdownPayload } : {}),
                },
              ],
            });
            for (const snap of commitRes.snapshots ?? []) {
              store.insertSnapshot({
                id: snap.id,
                ownerId: conflict.ownerId,
                planId: conflict.planId,
                deviceId: conflict.deviceId,
                targetKey: snap.targetKey,
                filePath: snap.filePath,
                kind: snap.kind,
                summary: snap.summary,
                createdAt: snap.createdAt,
              });
            }
          } else if (conflict.reason === 'local_deleted_hub_modified') {
            updatedAsset = store.deleteAsset(
              conflict.ownerId,
              conflict.kind,
              conflict.key,
              principal.id,
              conflict.hubRevision,
            );
            if (!updatedAsset) {
              throw new PierError('asset_not_found', '待删除的 Hub 资产不存在。', 404);
            }
            await callDevice(req, conflict.deviceId, 'commitBaselines', {
              workspaceId,
              ownerKey: conflict.ownerId,
              updates: [
                {
                  targetKey: conflict.targetKey,
                  kind: conflict.kind,
                  key: conflict.key,
                  baseRevision: updatedAsset.revision,
                  baseHash: '',
                  baseDeleted: true,
                  filePath: conflict.filePath,
                  markManaged: false,
                },
              ],
            });
          } else {
            throw new PierError(
              'invalid_request',
              '该冲突记录缺少可用的设备端内容，无法执行采用设备版操作。',
              400,
            );
          }
        } else if (resolution === 'keep_hub') {
          // Explicitly mark managed (including Skill manifest) and align baseline to current local hash
          // so the next plan cleanly pushes Hub's version. Require device ACK before marking resolved!
          await callDevice(req, conflict.deviceId, 'commitBaselines', {
            workspaceId,
            ownerKey: conflict.ownerId,
            updates: [
              {
                targetKey: conflict.targetKey,
                kind: conflict.kind,
                key: conflict.key,
                baseRevision: 0,
                baseHash: conflict.localHash ?? '',
                baseDeleted: conflict.localHash === null || conflict.localHash === undefined,
                filePath: conflict.filePath,
                markManaged: true,
                ...(conflict.kind === 'skill' ? { skillFiles: ['SKILL.md'] } : {}),
              },
            ],
          });
        }

        const resolved = store.resolveConflict(conflict.id, resolution)!;
        emitSyncEvent('conflict.resolved', resolved.id, resolved.ownerId, {
          resolution,
          kind: resolved.kind,
          key: resolved.key,
        });
        return {
          conflict: resolved,
          ...(updatedAsset ? { asset: updatedAsset } : {}),
        };
      });

      api.get<{ Querystring: { deviceId?: string; limit?: string } }>(
        '/sync/snapshots',
        async (req) => {
          const principal = requirePrincipal(req);
          const ownerId = ownerForPrincipal(principal);
          await authorize(req, 'read', 'sync-snapshots', ownerId, ownerId);
          const store = requireHubStore();
          const limit = req.query.limit ? Math.min(200, Math.max(1, Number(req.query.limit))) : 50;
          return {
            snapshots: store.listSnapshots(ownerId, {
              deviceId: req.query.deviceId,
              limit: Number.isFinite(limit) ? limit : 50,
            }),
          };
        },
      );

      api.post<{ Params: { id: string } }>('/sync/snapshots/:id/rollback', async (req) => {
        const principal = requirePrincipal(req);
        void principal;
        const store = requireHubStore();
        const snapshot = store.getSnapshot(req.params.id);
        if (!snapshot) throw new PierError('snapshot_not_found', '同步快照不存在。', 404);
        await authorize(req, 'write', 'sync-snapshot', snapshot.id, snapshot.ownerId);
        if (snapshot.rolledBackAt) {
          throw new PierError('already_rolled_back', '该快照已经回滚过。', 409);
        }

        const result = await callDevice<{
          rolledBack: boolean;
          snapshotId: string;
          filePath: string;
        }>(req, snapshot.deviceId, 'rollback', {
          workspaceId: host.workspace().id,
          ownerKey: snapshot.ownerId,
          snapshotId: snapshot.id,
        });

        const updated = store.markSnapshotRolledBack(snapshot.id)!;
        emitSyncEvent('snapshot.rolled_back', updated.id, updated.ownerId, {
          deviceId: updated.deviceId,
          filePath: updated.filePath,
        });
        return { snapshot: updated, result };
      });

      api.get('/sync/backup', async (req) => {
        const principal = requireAdminPrincipal(req);
        const ownerId = ownerForPrincipal(principal);
        await authorize(req, 'read', 'sync-backup', ownerId, ownerId);
        const store = requireHubStore();
        return { backup: sanitizeGitBackupConfig(store.getGitBackupConfig(ownerId)) };
      });

      api.put('/sync/backup', async (req) => {
        const principal = requireAdminPrincipal(req);
        const ownerId = ownerForPrincipal(principal);
        const body = parseBody(updateBackupBodySchema, req.body);
        await authorize(req, 'write', 'sync-backup', ownerId, ownerId);
        const store = requireHubStore();
        if (body.remoteUrl !== undefined && body.remoteUrl.trim() !== '') {
          validateGitRemoteUrl(body.remoteUrl);
        }
        const backup = store.saveGitBackupConfig(ownerId, body);
        return { backup: sanitizeGitBackupConfig(backup) };
      });

      api.post('/sync/backup/run', async (req) => {
        const principal = requireAdminPrincipal(req);
        const ownerId = ownerForPrincipal(principal);
        await authorize(req, 'write', 'sync-backup', ownerId, ownerId);
        const store = requireHubStore();
        const result = await runGitOneWayBackup({
          stateDir: host.stateDir,
          store,
          ownerId,
          env: options.env,
        });
        return {
          result,
          backup: sanitizeGitBackupConfig(store.getGitBackupConfig(ownerId)),
        };
      });
    },
    { allowUserPrincipals: true },
  );

  return {
    close() {
      unsubscribeWorkspace();
      hubStore?.close();
      hubStore = undefined;
    },
  };
}
