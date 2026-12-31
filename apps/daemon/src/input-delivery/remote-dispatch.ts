import {
  PierError,
  type Receipt,
  type ReplyImage,
  type ReplySettings,
  type TurnDelivery,
} from '@ai-pier/core';
import type { DeviceHub } from '../device-hub.ts';
import { dispatchRemoteMessage } from '../federated-send.ts';
import type { FederatedService } from '../federated-service.ts';
import { sanitizeSendInProgressErrorForCaller } from '../storage/send-in-progress.ts';
import type { JournalStorage } from '../storage/types.ts';

export async function executeRemoteSessionMessage(input: {
  service: FederatedService;
  hub?: DeviceHub;
  journal: JournalStorage;
  targetSessionId: string;
  requestId: string;
  text: string;
  envelopeText: string;
  images?: ReplyImage[];
  settings?: ReplySettings;
  effectiveSettings?: ReplySettings;
  permissionRevision?: number;
  delivery?: TurnDelivery;
  activeDelivery?: TurnDelivery;
  sendNowIfBusy?: boolean;
  allowAutoQueue: boolean;
  callerAccess: { principalId?: string; isAdmin: boolean; isShareGrant: boolean };
  assertNotAborted(): void;
  dispatch(send: (begin: () => void) => Promise<Receipt>): Promise<Receipt>;
  isBusyContention(error: unknown): boolean;
  enqueueToDaemon(): Promise<Receipt>;
  commitDelivered(executed: boolean): Promise<void>;
  notifySessionIdleHint(): void;
}): Promise<Receipt> {
  const {
    service,
    hub,
    journal,
    targetSessionId,
    requestId,
    text,
    envelopeText,
    images,
    settings,
    effectiveSettings,
    permissionRevision,
    delivery,
    activeDelivery,
    sendNowIfBusy,
    allowAutoQueue,
    callerAccess,
    assertNotAborted,
    dispatch,
    isBusyContention,
    enqueueToDaemon,
    commitDelivered,
    notifySessionIdleHint,
  } = input;

  if (text.length > 64_000) {
    throw new PierError('invalid_request', '附加上下文后超出远程设备的消息长度限制。', 400);
  }
  let appliedPermission: string | undefined;
  let remoteExecuted = false;
  const existedRemoteBefore = Boolean(await hub?.store.operationRoute(requestId));
  const remoteSettings =
    effectiveSettings && !settings?.permissionMode
      ? (() => {
          const { permissionMode: _inherited, ...rest } = effectiveSettings;
          return Object.keys(rest).length > 0 ? rest : undefined;
        })()
      : effectiveSettings;
  let remoteReceipt: Receipt;
  assertNotAborted();
  try {
    remoteReceipt = await dispatch(async (begin) => {
      begin();
      const result = await dispatchRemoteMessage(
        service,
        targetSessionId,
        requestId,
        {
          text,
          ...(activeDelivery && { delivery: activeDelivery }),
          ...(images?.length && { images }),
          ...(remoteSettings && { settings: remoteSettings }),
        },
        effectiveSettings?.permissionMode,
        {
          identityText: envelopeText,
          ...(sendNowIfBusy === true && !delivery ? { identityDelivery: null } : {}),
        },
      );
      appliedPermission = result.appliedPermission;
      remoteExecuted = result.dispatched !== undefined ? result.dispatched : !existedRemoteBefore;
      return result.receipt;
    });
  } catch (error) {
    if (allowAutoQueue && isBusyContention(error)) return await enqueueToDaemon();
    if (error instanceof PierError && error.code === 'send_in_progress') {
      throw sanitizeSendInProgressErrorForCaller(error, { requestId, ...callerAccess });
    }
    throw error;
  }
  // Only implicit sends (no caller-supplied single-turn permissionMode override)
  // converge durable preferences between Hub and Node.
  if (!settings?.permissionMode && appliedPermission) {
    await journal.rememberSessionPermissionMode(targetSessionId, appliedPermission, {
      expectedRevision: permissionRevision,
    });
  }
  await commitDelivered(remoteExecuted);
  notifySessionIdleHint();
  return remoteReceipt;
}
