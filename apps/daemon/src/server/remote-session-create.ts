import {
  PierError,
  type Agent,
  type PierMcpAccess,
  type Receipt,
  type ReplySettings,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { SessionCreatedInfo } from '@ai-pier/core/plugin';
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

export interface RemotePluginSessionDeps {
  service: PierService;
  journal: JournalStorage;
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

/**
 * Create a remote session for a plugin host call with a single lifecycle state machine
 * for `op-meta:<requestId>`:
 * - Persist pending security & `sessionCreated` ONLY inside `beforeDispatch`, after
 *   device/capability checks and `registerOperation` conflict validation succeed.
 * - Clear `op-meta:<requestId>` on definite remote rejections (never on `delivery_unknown`).
 * - Atomically consume `op-meta:<requestId>` via `applyPendingOperationSecurity` on
 *   synchronous settlement so `settings` never leaks and later operation polls cannot replay it.
 */
export async function createRemotePluginSession(
  deps: RemotePluginSessionDeps,
  input: RemotePluginSessionInput,
): Promise<Receipt> {
  if (!(deps.service instanceof FederatedService)) {
    throw new PierError('device_not_found', '设备不存在。', 404);
  }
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
  const pendingMeta: PendingOperationSecurity | undefined =
    permissionMode || sessionCreated
      ? {
          ...(permissionMode && { permissionMode }),
          ...(sessionCreated && { sessionCreated }),
        }
      : undefined;

  let savedPending = false;
  let receipt: Receipt;
  try {
    receipt = await deps.service.createRemoteSession(
      input.deviceId,
      {
        agent: input.agent,
        cwd: input.cwd,
        text: input.text,
        requestId: input.requestId,
        pierMcp: remotePierMcp,
        ...(input.restrictedPluginId && { restrictedPluginId: input.restrictedPluginId }),
        ...(input.settings && { settings: input.settings }),
      },
      pendingMeta
        ? {
            beforeDispatch: async () => {
              await deps.journal.savePendingOperationSecurity(input.requestId, pendingMeta);
              savedPending = true;
            },
          }
        : undefined,
    );
  } catch (error) {
    if (savedPending && isDefiniteRemoteCreateFailure(error)) {
      await deps.journal.clearPendingOperationSecurity(input.requestId);
    }
    throw error;
  }

  if (receipt.sessionId) {
    const consumed = pendingMeta
      ? await deps.journal.applyPendingOperationSecurity(input.requestId, receipt.sessionId, {
          queueSessionCreated: false,
        })
      : false;
    if (!consumed && permissionMode) {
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
