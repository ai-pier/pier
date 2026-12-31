import { channel } from 'node:diagnostics_channel';
import {
  inputBindingProofKinds,
  isPermissionModeWithinCeiling,
  isValidImageAssetKey,
  nativeIdPattern,
  PierError,
  type Operation,
  type ReplyImage,
  type ReplySettings,
  type TurnDelivery,
} from '@ai-pier/core';
import { z } from 'zod';
import type { sendPolicySchema } from './device-wire.ts';
import type { DeviceHub } from './device-hub.ts';
import type { FederatedService } from './federated-service.ts';
import { isTransientPreDeliveryJournalError } from './storage/journal-logic.ts';

const federatedRouteChannel = channel('ai-pier.federated.route');

export interface RemoteDispatchIdentityOptions {
  /**
   * Authorized original client text before dynamic plugin prompt contributions.
   */
  identityText?: string;
  /**
   * Client-owned delivery before daemon-synthesized steer promotion.
   * `null` strips any synthesized `delivery` from Hub registration digest so
   * replays converge idempotently instead of throwing `request_conflict`.
   */
  identityDelivery?: TurnDelivery | null;
}

/** Build the Hub registration identity object for a remote RPC operation. */
export function buildRemoteOperationIdentity(
  kind: 'message' | 'interrupt' | 'approval' | 'question',
  payload: object,
  explicitPermission: boolean,
  options?: RemoteDispatchIdentityOptions,
): object {
  if (kind !== 'message') return payload;
  const identity: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  if (options?.identityText !== undefined) {
    identity.text = options.identityText;
  }
  if (options && 'identityDelivery' in options) {
    if (options.identityDelivery) identity.delivery = options.identityDelivery;
    else delete identity.delivery;
  }
  if (explicitPermission) identity.explicitPermission = true;
  return identity;
}

/** Convert a previously recorded remote Operation into a replay response (or rethrow its recorded error). */
export function resolveRecalledRemoteOperation(op: Operation, hasPolicy: boolean): unknown {
  if (op.state === 'completed' && op.receipt) {
    return hasPolicy ? { receipt: op.receipt, dispatched: false } : op.receipt;
  }
  if (op.state === 'failed' || op.state === 'unknown') {
    throw new PierError(
      op.error?.code ?? 'delivery_unknown',
      op.error?.message ?? '原请求执行失败，请核对原会话状态。',
      op.error?.status ?? 409,
      undefined,
      op.error?.details,
    );
  }
  throw new PierError(
    'delivery_unknown',
    '此请求已登记，尚无最终回执。请查看原会话核对送达情况',
    409,
  );
}

/** Execute a remote write RPC with client-owned identity digest; never bypasses remote auth/lock checks. */
export async function executeRemoteOperationDispatch(input: {
  hub: DeviceHub;
  ref: { device: string; session: string };
  kind: 'message' | 'interrupt' | 'approval' | 'question';
  requestId: string;
  payload: object;
  sendPolicy?: z.input<typeof sendPolicySchema>;
  options?: RemoteDispatchIdentityOptions;
  recallRemoteOperation(requestId: string): Promise<Operation | undefined>;
}): Promise<unknown> {
  const { hub, ref, kind, requestId, payload, sendPolicy, options, recallRemoteOperation } = input;
  const method = kind === 'message' ? 'send' : kind === 'approval' ? 'decision' : kind;
  const identity = buildRemoteOperationIdentity(
    kind,
    payload,
    Boolean(sendPolicy && !sendPolicy.inheritedPermissionMode),
    options,
  );
  const synthesizedNoClientDelivery = kind === 'message' && options?.identityDelivery === null;
  const supportsDeliveryIdentity =
    synthesizedNoClientDelivery &&
    hub.deviceCapabilities?.(ref.device)?.sendDeliveryIdentity === true;
  const existedBefore = Boolean(await hub.store.operationRoute(requestId));
  const hadPriorRoute = synthesizedNoClientDelivery && !supportsDeliveryIdentity && existedBefore;
  const params = {
    id: ref.session,
    requestId,
    ...payload,
    ...(sendPolicy && { sendPolicy }),
    ...(supportsDeliveryIdentity && { identityDelivery: null }),
  };
  let registeredOnHub = false;
  const settleRoute = async (outcome: 'confirm' | 'release_transient') => {
    if (!registeredOnHub || !hub.store.settleOperationRoute) return;
    try {
      await hub.store.settleOperationRoute(requestId, ref.device, ref.session, outcome);
    } catch (settleError) {
      const detail = {
        operationId: requestId,
        device: ref.device,
        session: ref.session,
        outcome,
        error: settleError instanceof Error ? settleError.message : String(settleError),
      };
      federatedRouteChannel.publish(detail);
      console.warn('[ai-pier] failed to settle remote operation route:', JSON.stringify(detail));
    }
  };
  try {
    const response = await hub.call(ref.device, method, params, async () => {
      await hub.store.registerOperation(requestId, ref.device, ref.session, kind, identity, {
        provisional: true,
      });
      registeredOnHub = true;
    });
    await settleRoute('confirm');
    return response;
  } catch (error) {
    if (registeredOnHub) {
      await settleRoute(
        isTransientPreDeliveryJournalError(error) ? 'release_transient' : 'confirm',
      );
    }
    // Legacy nodes without `sendDeliveryIdentity` compute their journal digest using the
    // synthesized steer delivery. Only after Hub identity matched AND the remote node
    // passed auth/permission-lock/prepareSend (failing solely at journal digest recall)
    // may we recall the retained operation outcome.
    if (
      hadPriorRoute &&
      registeredOnHub &&
      !supportsDeliveryIdentity &&
      error instanceof PierError &&
      error.code === 'request_conflict'
    ) {
      const recalled = await recallRemoteOperation(requestId);
      if (recalled) {
        return resolveRecalledRemoteOperation(recalled, Boolean(sendPolicy));
      }
    }
    throw error;
  }
}

const receipt = z.strictObject({
  nativeId: z.string().regex(nativeIdPattern),
  queued: z.boolean().optional(),
  queuedId: z.string().optional(),
  queuePosition: z.number().int().positive().optional(),
  interruptedTurnId: z.string().optional(),
  turnId: z.string().optional(),
  sessionId: z.string().optional(),
  clientMessageId: z.string().optional(),
  nativeGroupId: z.string().min(1).max(256).optional(),
  inputProofKind: z.enum(inputBindingProofKinds).optional(),
  assetIds: z.array(z.string().refine(isValidImageAssetKey)).max(64).optional(),
  turnStatus: z.literal('failed').optional(),
  redirectedFromSessionId: z.string().min(1).max(256).optional(),
  redirectedToSessionId: z.string().min(1).max(256).optional(),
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
  options?: RemoteDispatchIdentityOptions,
) {
  // Only permission-bearing sends need a dispatch report for Hub writeback.
  // Ordinary messages and explicit steer/queue retain the plain RPC contract.
  const policy = permissionMode
    ? { inheritedPermissionMode: message.settings?.permissionMode ? undefined : permissionMode }
    : undefined;
  let response: unknown;
  try {
    response = await service.dispatchRemote(id, 'message', requestId, message, policy, options);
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
    dispatched: result.data.dispatched,
    appliedPermission: result.data.dispatched ? result.data.permissionMode : undefined,
  };
}
