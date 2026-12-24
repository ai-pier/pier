import {
  isPermissionModeWithinCeiling,
  nativeIdPattern,
  PierError,
  type ReplyImage,
  type ReplySettings,
  type TurnDelivery,
} from '@ai-pier/core';
import { z } from 'zod';
import type { FederatedService } from './federated-service.ts';

const receipt = z.strictObject({
  nativeId: z.string().regex(nativeIdPattern),
  queued: z.boolean().optional(),
  queuedId: z.string().optional(),
  queuePosition: z.number().int().positive().optional(),
  turnId: z.string().optional(),
  sessionId: z.string().optional(),
  clientMessageId: z.string().optional(),
  turnStatus: z.literal('failed').optional(),
});
const policyResult = z.discriminatedUnion('dispatched', [
  z.strictObject({
    receipt,
    dispatched: z.literal(true),
    permissionMode: z.string().min(1).max(64),
  }),
  z.strictObject({ receipt, dispatched: z.literal(false) }),
]);
const plainResult = receipt.transform((receipt) => ({ receipt, dispatched: undefined }));

// Revisions order writes within one journal only. An implicit message must
// respect both durable choices, even when the turn ends during dispatch.
export function inheritedSendMode(local: string | undefined, inherited: string | undefined) {
  if (!local || !inherited) return local ?? inherited;
  if (isPermissionModeWithinCeiling(local, inherited)) return local;
  if (isPermissionModeWithinCeiling(inherited, local)) return inherited;
  throw new PierError(
    'permission_mode_unavailable',
    '两端记住的权限模式无法比较，请明确选择本次发送的权限模式。',
    409,
  );
}

/** Bind both journals to the caller's payload. Policy belongs only on the wire. */
export async function dispatchRemoteMessage(
  service: FederatedService,
  id: string,
  requestId: string,
  message: {
    text: string;
    delivery?: TurnDelivery;
    images?: ReplyImage[];
    settings?: ReplySettings;
  },
  permissionMode: string | undefined,
) {
  // Only permission-bearing sends need a dispatch report for Hub writeback.
  // Ordinary messages and explicit steer/queue retain the plain RPC contract.
  const policy = permissionMode
    ? { inheritedPermissionMode: message.settings?.permissionMode ? undefined : permissionMode }
    : undefined;
  let response: unknown;
  try {
    response = await service.dispatchRemote(id, 'message', requestId, message, policy);
  } catch (error) {
    if (!(error instanceof PierError) || error.code !== 'request_conflict') throw error;
    throw new PierError(
      error.code,
      error.message + '请核对原会话，并用原请求标识查询操作回执。',
      error.status,
      error.severity,
      error.details,
    );
  }
  const result = (policy ? policyResult : plainResult).safeParse(response);
  if (
    !result.success ||
    (result.data.dispatched &&
      (!permissionMode ||
        (message.settings?.permissionMode
          ? result.data.permissionMode !== message.settings.permissionMode
          : !isPermissionModeWithinCeiling(result.data.permissionMode, permissionMode))))
  )
    throw new PierError('delivery_unknown', '设备未返回有效的投递回执，请核对原会话。', 502);
  return {
    receipt: result.data.receipt,
    appliedPermission: result.data.dispatched ? result.data.permissionMode : undefined,
  };
}
