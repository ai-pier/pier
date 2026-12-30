import {
  PierError,
  type Agent,
  type PierMcpAccess,
  type Receipt,
  type ReplySettings,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { SessionCreatedInfo } from '@ai-pier/core/plugin';
import type { CollaborativeCreation, RemoteCreationSecurity } from '../create-session.ts';
import { FederatedService } from '../federated-service.ts';
import type { JournalStorage, PendingOperationSecurity } from '../storage/types.ts';

function isDefiniteRemoteCreateFailure(error: unknown): boolean {
  if (!(error instanceof PierError)) return false;
  if (
    error.code === 'delivery_unknown' ||
    error.code === 'device_offline' ||
    error.code === 'device_call_timeout' ||
    error.code === 'send_in_progress' ||
    error.code === 'operation_in_progress' ||
    error.code === 'source_identity_mismatch'
  ) {
    return false;
  }
  return error.status !== 502 && error.status !== 503 && error.status !== 504;
}

function compactPendingSecurity(
  meta?: PendingOperationSecurity,
): PendingOperationSecurity | undefined {
  if (!meta) return undefined;
  const cleaned: PendingOperationSecurity = {
    ...(meta.permissionMode !== undefined && { permissionMode: meta.permissionMode }),
    ...(meta.persistPermission !== undefined && { persistPermission: meta.persistPermission }),
    ...(meta.permissionRevision !== undefined && { permissionRevision: meta.permissionRevision }),
    ...(meta.maxPermissionMode !== undefined && { maxPermissionMode: meta.maxPermissionMode }),
    ...(meta.isolation !== undefined && { isolation: meta.isolation }),
    ...(meta.sessionCreated !== undefined && { sessionCreated: meta.sessionCreated }),
    ...(meta.humanSend !== undefined && { humanSend: meta.humanSend }),
  };
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export interface RemoteSessionCreateDeps {
  service: PierService;
  journal: JournalStorage;
}

/**
 * Single lifecycle state machine for remote session creation `op-meta:<requestId>`,
 * shared by plugin host creation and `/api/workspace/sessions`:
 * - Filter out `undefined` keys and persist `op-meta:<requestId>` ONLY inside
 *   `beforeDispatch`, after device/capability checks and `registerOperation`
 *   conflict validation succeed.
 * - Clear `op-meta:<requestId>` on definite remote rejections (never on
 *   `delivery_unknown` / 502 / 503 / 504 or in-progress conflicts).
 * - Atomically consume `op-meta:<requestId>` via `applyPendingOperationSecurity`
 *   on synchronous settlement so `settings` never leaks and later polls cannot replay it.
 */
export async function createRemoteSessionWithPendingSecurity(
  deps: RemoteSessionCreateDeps,
  input: {
    deviceId: string;
    creation: CollaborativeCreation & RemoteCreationSecurity;
    pendingSecurity?: PendingOperationSecurity;
  },
): Promise<{ receipt: Receipt; consumedPending: boolean }> {
  if (!(deps.service instanceof FederatedService)) {
    throw new PierError('device_not_found', '设备不存在。', 404);
  }
  const pendingMeta = compactPendingSecurity(input.pendingSecurity);
  let savedPending = false;
  let receipt: Receipt;
  try {
    receipt = await deps.service.createRemoteSession(
      input.deviceId,
      input.creation,
      pendingMeta
        ? {
            beforeDispatch: async () => {
              await deps.journal.savePendingOperationSecurity(
                input.creation.requestId,
                pendingMeta,
              );
              savedPending = true;
            },
          }
        : undefined,
    );
  } catch (error) {
    if (savedPending && isDefiniteRemoteCreateFailure(error)) {
      await deps.journal.clearPendingOperationSecurity(input.creation.requestId);
    }
    throw error;
  }

  const consumedPending =
    receipt.sessionId && pendingMeta
      ? await deps.journal.applyPendingOperationSecurity(
          input.creation.requestId,
          receipt.sessionId,
          { queueSessionCreated: false },
        )
      : false;
  return { receipt, consumedPending };
}

export interface RemotePluginSessionDeps extends RemoteSessionCreateDeps {
  notifySessionCreated: (event: SessionCreatedInfo) => Promise<void>;
}

export interface RemotePluginSessionInput {
  deviceId: string;
  agent: Agent;
  cwd: string;
  text: string;
  requestId: string;
  pierMcp?: PierMcpAccess;
  restrictedPluginId?: string;
  settings?: ReplySettings;
  pluginData?: Record<string, unknown>;
}

export async function createRemotePluginSession(
  deps: RemotePluginSessionDeps,
  input: RemotePluginSessionInput,
): Promise<Receipt> {
  const permissionMode = input.settings?.permissionMode;
  const remotePierMcp: PierMcpAccess = input.pierMcp ?? 'read-write';
  const sessionCreated = input.pluginData
    ? {
        agent: input.agent,
        cwd: input.cwd,
        deviceId: input.deviceId,
        requestId: input.requestId,
        pierMcp: remotePierMcp,
        pluginData: input.pluginData,
      }
    : undefined;
  const { receipt, consumedPending } = await createRemoteSessionWithPendingSecurity(deps, {
    deviceId: input.deviceId,
    creation: {
      agent: input.agent,
      cwd: input.cwd,
      text: input.text,
      requestId: input.requestId,
      pierMcp: remotePierMcp,
      ...(input.restrictedPluginId && { restrictedPluginId: input.restrictedPluginId }),
      ...(input.settings && { settings: input.settings }),
    },
    pendingSecurity: {
      ...(permissionMode && { permissionMode, persistPermission: true }),
      ...(sessionCreated && { sessionCreated }),
    },
  });

  if (receipt.sessionId) {
    if (!consumedPending && permissionMode) {
      await deps.journal.rememberSessionPermissionMode(receipt.sessionId, permissionMode);
    }
    await deps.notifySessionCreated({
      sessionId: receipt.sessionId,
      agent: input.agent,
      cwd: input.cwd,
      deviceId: input.deviceId,
      requestId: input.requestId,
      pierMcp: remotePierMcp,
      pluginData: input.pluginData,
    });
  }
  return receipt;
}
